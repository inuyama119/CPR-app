import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Camera, ArrowLeft, AlertCircle, Loader2, Activity, User2, Clock, RotateCcw } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { globalPoseLandmarker, preloadAIModel, nextDetectTs, getLastDetectTs, nowMs } from '../lib/poseModel.js';

// ── 解析の設定 ────────────────────────────────────────────────────────────────
const UI_UPDATE_MS   = 250;   // 進捗・傾き・回数の画面更新は 1 秒に 4 回まで
const OVERLAY_MAX_PX = 720;   // 骨格を描く透明キャンバスの長辺の上限（4K 動画でも表示には十分）
const RATE_STEPS     = [1, 0.75, 0.5, 0.35, 0.25];  // 解析が追いつかないときに選ぶ再生速度の段（細かく変えない）
const RATE_CALIBRATE_SAMPLES = 8;   // 最初の何回分の処理時間で再生速度を決めるか（最初の2回は準備の重さが乗るので除く）
const SKIP_SEC       = 3;     // 動画の最初と最後の 3 秒は数えない（構え・片付け）
const WARMUP_SEC     = 1.0;   // 数え始める 1 秒前から解析する。手首の動きのならし（平滑化）と、
                               // 再生速度の決定・調整を、数える区間に入る前に済ませるため
const MIN_COMPRESSIONS = 5;   // これ未満しか圧迫を検出できなければ「計測できなかった」として扱う
const SAMPLE_SEC     = 1 / 15; // 解析の間隔（動画の時間で）。30fps 動画なら 1コマおき
                               // 6本の測定用動画で、全コマ解析とほぼ同じ回数・テンポになることを確認済み

const VideoEvaluation = () => {
  const navigate = useNavigate();
  const videoRef = useRef(null);
  const canvasRef = useRef(null);
  const inputRef = useRef(null);
  const loopRef = useRef({ kind: null, id: null });   // rVFC / rAF のハンドル
  const endTimerRef = useRef(null);                   // 解析の終わりを見張るタイマー
  const runIdRef = useRef(0);                         // 解析の回ごとの番号（古い回の見張りが新しい回を止めないように）

  const [videoSrc, setVideoSrc] = useState(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [isModelLoaded, setIsModelLoaded] = useState(!!globalPoseLandmarker);
  const [modelFailed, setModelFailed] = useState(false);
  const [videoError, setVideoError] = useState(null);   // 動画を読み込めない・再生できないときの案内
  const [progress, setProgress] = useState(0);
  const [debugData, setDebugData] = useState({ tilt: 0, compressions: 0 });
  const [showInstructions, setShowInstructions] = useState(true);

  const newStats = () => ({
    tiltValues: [], bpmValues: [], lastY: -1, prevDiff: null, prevTime: null,
    isMovingDown: false, lastCompTime: null, compressions: 0, tilt: 0,
  });
  const statsRef = useRef(newStats());
  const isAnalyzingRef = useRef(false);
  const fileInfoRef = useRef('');   // 選んだ動画の形式・サイズ（エラー表示用）
  // 再生速度の自動調整に使う値
  const perfRef = useRef({ procEma: 0, lastMediaTime: -1, lastSeenTime: -1, frameSec: 1 / 30, lastUi: 0, samples: 0, rateIdx: 0, skipTimes: [], calib: [], lastRateChangeAt: 0, lastFrameAt: 0, startAt: 0 });

  const loadModel = async () => {
    setModelFailed(false);
    const ok = await preloadAIModel();
    if (ok && globalPoseLandmarker) setIsModelLoaded(true);
    else setModelFailed(true);
  };

  const stopLoop = () => {
    const { kind, id } = loopRef.current;
    const v = videoRef.current;
    if (kind === 'vfc' && v && typeof v.cancelVideoFrameCallback === 'function') v.cancelVideoFrameCallback(id);
    if (kind === 'raf') cancelAnimationFrame(id);
    loopRef.current = { kind: null, id: null };
    clearInterval(endTimerRef.current);
    endTimerRef.current = null;
    if (v) v.onpause = null;
  };

  useEffect(() => {
    let alive = true;
    if (!globalPoseLandmarker) {
      preloadAIModel().then((ok) => {
        if (!alive) return;
        if (ok && globalPoseLandmarker) setIsModelLoaded(true);
        else setModelFailed(true);
      });
    }
    return () => { alive = false; isAnalyzingRef.current = false; stopLoop(); };
  }, []);

  // videoSrc（動画ファイルの Blob URL）のメモリ解放
  // handleFileChange では前の URL を即時 revoke しているが、
  // アンマウント時（結果画面遷移後）に現在の URL が残るため useEffect で確実に解放する
  useEffect(() => {
    return () => { if (videoSrc) URL.revokeObjectURL(videoSrc); };
  }, [videoSrc]);

  useEffect(() => {
    if (showInstructions) {
      document.body.style.overflow = 'hidden';
    } else {
      document.body.style.overflow = 'unset';
    }
    return () => { document.body.style.overflow = 'unset'; };
  }, [showInstructions]);

  // 解析中に画面ロックやアプリ切り替えで動画が止まったら、戻ってきたときに再開する
  // （以前は一時停止＝終了とみなし、途中までのデータで結果に進んでいた）
  useEffect(() => {
    const onVisible = () => {
      const v = videoRef.current;
      if (document.visibilityState === 'visible' && isAnalyzingRef.current && v && v.paused && !v.ended) {
        v.play().catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  const handleFileChange = (e) => {
    const file = e.target.files[0];
    // 注意: ここで e.target.value = '' としてはいけない。iPhone では写真ライブラリの動画が
    // 一時ファイルとして渡され、入力欄を空にするとそのファイルが読めなくなり、動画が表示も再生もされなくなる。
    if (file) {
      // 解析中に別動画を選択した場合: ループを止めて isProcessing もリセット
      isAnalyzingRef.current = false;
      stopLoop();
      setIsProcessing(false);
      setVideoError(null);
      // 読み込めなかったときに原因を絞れるよう、形式とサイズを覚えておく
      fileInfoRef.current = `${file.type || '形式不明'}・${(file.size / 1048576).toFixed(1)}MB`;
      // Blob URL はこの場（ファイルが確実に読める時点）で作る。setState の中で作ると次の描画まで遅れる
      const url = URL.createObjectURL(file);
      setVideoSrc(prev => {
        if (prev) URL.revokeObjectURL(prev);
        return url;
      });
      resetStats();
      setProgress(0);
    }
  };

  const resetStats = () => {
    statsRef.current = newStats();
    setDebugData({ tilt: 0, compressions: 0 });
    isAnalyzingRef.current = false;
  };

  const startAnalysis = async () => {
    if (!videoRef.current || !globalPoseLandmarker) return;
    setIsProcessing(true);
    isAnalyzingRef.current = true;
    const runId = ++runIdRef.current;
    statsRef.current = newStats();
    perfRef.current = { procEma: 0, lastMediaTime: -1, lastSeenTime: -1, frameSec: 1 / 30, lastUi: 0, samples: 0, rateIdx: 0, skipTimes: [], calib: [], lastRateChangeAt: 0, lastFrameAt: 0, startAt: 0 };
    const video = videoRef.current;
    video.playbackRate = 1;
    setVideoError(null);

    // iPhone は再生を始めるまで動画を読み込まないことがある。また、待ち時間のあとに play() すると
    // 「タップによる再生」と見なされず拒まれることがある。そこでタップの中ですぐ再生を始め、
    // 読み込みが進んだら一旦止めて先頭に戻してから解析する。
    try {
      await video.play();
      video.pause();
    } catch (e) {
      console.warn('Video play blocked:', e);
      isAnalyzingRef.current = false;
      setIsProcessing(false);
      setVideoError(`動画を再生できませんでした（${e?.name || 'エラー'}）。低電力モードがオンの場合はオフにするか、別の動画でお試しください`);
      return;
    }
    if (!isAnalyzingRef.current) return;

    // 動画が十分バッファされるまで待つ（readyState 3以上 = HAVE_FUTURE_DATA）
    // video.load() は呼ばない: preload="auto" で既にバッファ済みの場合に再ロードが起きて逆効果
    if (video.readyState < 3) {
      await new Promise((resolve) => {
        let timeoutId;
        let onLoadedData;
        const onReady = () => {
          clearTimeout(timeoutId);
          video.removeEventListener('canplaythrough', onReady);
          video.removeEventListener('loadeddata', onLoadedData);
          resolve();
        };
        // loadeddata は readyState 2以上で発火するが、ここでは readyState >= 3 を条件にする
        onLoadedData = () => { if (video.readyState >= 3) onReady(); };
        video.addEventListener('canplaythrough', onReady, { once: true });
        video.addEventListener('loadeddata', onLoadedData, { once: true });
        // 最大 5 秒のタイムアウト（無限待ち防止）
        timeoutId = setTimeout(onReady, 5000);
      });
    }
    if (!isAnalyzingRef.current) return;   // 待っている間に別の動画が選ばれた

    // ① 最初の 3 秒は数えないので解析もしない。数え始める 0.5 秒前（平滑化のならし）から再生する。
    //    数える区間が無いほど短い動画は、これまでどおり先頭から。
    const dur0 = isFinite(video.duration) ? video.duration : 0;
    const startAt = dur0 > SKIP_SEC * 2 ? SKIP_SEC - WARMUP_SEC : 0;
    perfRef.current.startAt = startAt;
    video.currentTime = startAt;
    await new Promise((resolve) => {
      const timeoutId = setTimeout(resolve, 1000); // フォールバック
      video.addEventListener('seeked', () => {
        clearTimeout(timeoutId);
        resolve();
      }, { once: true });
    });
    if (!isAnalyzingRef.current) return;

    // この動画でも 1 回ウォームアップ推論しておく（GPU パイプラインを完全に温める）
    try {
      globalPoseLandmarker.detectForVideo(video, nextDetectTs(nowMs()));
    } catch { /* ウォームアップの失敗は解析に影響しない */ }

    // 推論に渡すタイムスタンプ = 解析開始時刻 + 動画内の時刻。
    // 動画の時間軸で渡すので、再生を遅くしても動きの速さの解釈がずれない。
    const tsBase = getLastDetectTs() + 1000;
    // 終了の判定。iPhone の Safari は撮影した動画を最後のコマまで再生しても ended を出さずに
    // 止まることがある（記録上の長さが最後のコマより少し長い）。そこで次のどれかで終わりとみなす:
    //   ・ended が来た
    //   ・終わりの 0.5 秒以内で一時停止した
    //   ・終わりの 1 秒以内で、1.5 秒以上新しいコマが来ない（画面が表示中のときだけ）
    // 途中での一時停止（画面ロックなど）は終わりとみなさず、画面に戻ったときに再開する。
    // 最後の 3 秒は回数に数えないので、少し手前で終えても結果は変わらない。
    const finishIfDone = () => {
      if (!isAnalyzingRef.current || videoRef.current !== video) return;
      const dur = video.duration;
      if (!isFinite(dur) || dur <= 0) return;
      const pos = Math.max(video.currentTime, perfRef.current.lastMediaTime);
      const stalled = nowMs() - (perfRef.current.lastFrameAt || 0) > 1500;
      if (video.ended
        || (video.paused && pos >= dur - 0.5)
        || (stalled && pos >= dur - 1.0 && document.visibilityState === 'visible')) {
        finalizeAnalysis();
      }
    };
    video.onended = finishIfDone;
    video.onpause = finishIfDone;
    clearInterval(endTimerRef.current);
    endTimerRef.current = setInterval(finishIfDone, 500);

    try {
      await video.play();
    } catch (e) {
      console.warn('Video play blocked:', e);
      isAnalyzingRef.current = false;
      stopLoop();
      video.onended = null;
      setIsProcessing(false);
      setVideoError(`動画を再生できませんでした（${e?.name || 'エラー'}）。もう一度「解析を開始」を押してください`);
      return;
    }

    // 1コマ表示されるごとに1回だけ推論する（requestVideoFrameCallback）。
    // 未対応ブラウザは rAF で回し、動画時刻が進んでいないコマ（同じコマ）は推論しない。
    if (typeof video.requestVideoFrameCallback === 'function') {
      const onFrame = (_now, meta) => {
        if (!isAnalyzingRef.current) return;
        analyzeFrame(meta.mediaTime, tsBase);
        if (!isAnalyzingRef.current) return;   // 今のコマで解析が終わった
        loopRef.current = { kind: 'vfc', id: video.requestVideoFrameCallback(onFrame) };
      };
      loopRef.current = { kind: 'vfc', id: video.requestVideoFrameCallback(onFrame) };
    } else {
      const onTick = () => {
        if (!isAnalyzingRef.current) return;
        analyzeFrame(video.currentTime, tsBase);
        if (!isAnalyzingRef.current) return;
        loopRef.current = { kind: 'raf', id: requestAnimationFrame(onTick) };
      };
      loopRef.current = { kind: 'raf', id: requestAnimationFrame(onTick) };
    }

    // 見張り: 再生を始めて 5 秒たっても1コマも解析できていなければ、止まっている理由を表示する
    // （iPhone で「解析が進まない」ときに、どこで止まっているかを画面から読み取れるように）
    const watchedVideo = video;
    setTimeout(() => {
      if (!isAnalyzingRef.current || videoRef.current !== watchedVideo || runIdRef.current !== runId) return;
      if (perfRef.current.lastMediaTime >= 0) return;   // 解析は進んでいる
      // 止める前の状態を記録する（止めた後だと必ず「停止」と出てしまう）
      const st = `状態: 読込${watchedVideo.readyState}・再生${watchedVideo.paused ? '停止' : '中'}・位置${watchedVideo.currentTime.toFixed(1)}秒・幅${watchedVideo.videoWidth}・${typeof watchedVideo.requestVideoFrameCallback === 'function' ? 'VFC' : 'RAF'}`;
      isAnalyzingRef.current = false;
      stopLoop();
      watchedVideo.onended = null;
      watchedVideo.pause();
      setIsProcessing(false);
      setVideoError(`解析が始まりませんでした。もう一度「解析を開始」を押してください（${st}）`);
    }, 5000);
  };

  // ── 1コマ解析 ───────────────────────────────────────────────────────────────
  const analyzeFrame = (mediaTime, tsBase) => {
    const video = videoRef.current;
    const lm = globalPoseLandmarker;
    if (!video || !lm || video.readyState < 2 || video.videoWidth === 0) return;

    const perf = perfRef.current;
    if (mediaTime <= perf.lastSeenTime) return;            // 同じコマ
    const seenGap = perf.lastSeenTime >= 0 ? mediaTime - perf.lastSeenTime : 0;
    // コマ間隔は「観測した最短の間隔」（ただし 1/30 秒以下）。平均を取ると、飛ばしたコマの
    // 2コマ分の間隔まで学習してしまい「間に合っている」と誤判定する。60fps 動画なら 1/60 を覚える。
    if (seenGap > 1 / 240) perf.frameSec = Math.min(perf.frameSec, seenGap);
    perf.lastSeenTime = mediaTime;
    perf.lastFrameAt = nowMs();

    // ② SAMPLE_SEC（1/15 秒）ごとに1回だけ解析する。30fps 動画なら 1コマおき。
    //    半コマ分の余裕を持たせ、コマの時刻の細かなずれで1つ飛ばしてしまわないようにする。
    const sinceLast = perf.lastMediaTime >= 0 ? mediaTime - perf.lastMediaTime : Infinity;
    if (sinceLast < SAMPLE_SEC - perf.frameSec * 0.5) return;
    // 予定より 3/4 コマ以上遅れた＝解析が追いつかず取りこぼした
    const skipped = isFinite(sinceLast) && sinceLast > SAMPLE_SEC + perf.frameSec * 0.75;
    perf.lastMediaTime = mediaTime;

    const t0 = nowMs();
    try {
      const results = lm.detectForVideo(video, nextDetectTs(tsBase + mediaTime * 1000));
      if (results.landmarks && results.landmarks.length > 0) {
        processFrame(results.landmarks[0], mediaTime);
      }
    } catch (e) {
      console.warn("MediaPipe inference error:", e);
    }
    const procMs = nowMs() - t0;

    // 解析が間隔に間に合わないと取りこぼしてしまう（遅い端末ほど結果が変わる原因）ので、
    // 処理時間に合わせて再生を遅くする。ただし速度を細かく上げ下げすると動きが揺れてかくつく
    // （以前は 1 秒に約 3 回変わっていた）。そこで:
    //   ・最初の RATE_CALIBRATE_SAMPLES 回（数えない助走区間）で処理時間を測り、決まった段から1つ選ぶ
    //   ・その後は、1.5 秒以内に 2 回取りこぼしたときだけ一段下げる（上げ直しはしない）
    perf.procEma = perf.procEma ? 0.85 * perf.procEma + 0.15 * procMs : procMs;
    perf.samples += 1;
    if (perf.samples > 2) perf.calib.push(procMs);   // 最初の2回は準備の重さが乗るので見積もりに使わない
    const now0 = nowMs();
    if (perf.samples === RATE_CALIBRATE_SAMPLES) {
      // 見積もりは中央値。描画やデコードの分も見込んで、間隔の 65% に収まる速さを選ぶ
      const sorted = [...perf.calib].sort((a, b) => a - b);
      const typical = sorted[sorted.length >> 1] || perf.procEma;
      const fit = (SAMPLE_SEC * 1000 * 0.65) / typical;   // この速さなら間に合う、という上限
      const idx = RATE_STEPS.findIndex(r => r <= fit);
      perf.rateIdx = idx < 0 ? RATE_STEPS.length - 1 : idx;
      perf.lastRateChangeAt = now0;
      video.playbackRate = RATE_STEPS[perf.rateIdx];
    } else if (perf.samples > RATE_CALIBRATE_SAMPLES && skipped && now0 - perf.lastRateChangeAt > 1000) {
      perf.skipTimes = perf.skipTimes.filter(t => now0 - t < 1500);
      perf.skipTimes.push(now0);
      if (perf.skipTimes.length >= 2 && perf.rateIdx < RATE_STEPS.length - 1) {
        perf.rateIdx += 1;
        perf.skipTimes = [];
        perf.lastRateChangeAt = now0;
        video.playbackRate = RATE_STEPS[perf.rateIdx];
      }
    }

    const duration = video.duration && isFinite(video.duration) ? video.duration : 0;
    const endAt = duration - SKIP_SEC;

    // 画面の更新は間引く（毎回 React を描き直すと、それ自体が重さの原因になる）
    const now = nowMs();
    if (now - perf.lastUi >= UI_UPDATE_MS) {
      perf.lastUi = now;
      const span = endAt - perf.startAt;
      setProgress(span > 0 ? Math.max(0, Math.min(100, ((mediaTime - perf.startAt) / span) * 100)) : 100);
      const s = statsRef.current;
      setDebugData({ tilt: Math.round(s.tilt), compressions: s.compressions });
    }

    // ① 最後の 3 秒は数えないので解析もしない。数える区間の終わりに来たら結果へ
    if (duration > 0 && mediaTime >= endAt) finalizeAnalysis();
  };

  const processFrame = (landmarks, videoTime) => {
    const stats = statsRef.current;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;

    // 骨格を描くキャンバスは表示に足りる大きさに抑える（動画と同じ解像度にしない）。
    // 座標は 0〜1 の割合なので、縮めても位置はずれない。
    const scale = Math.min(1, OVERLAY_MAX_PX / Math.max(video.videoWidth, video.videoHeight));
    const cw = Math.round(video.videoWidth * scale);
    const ch = Math.round(video.videoHeight * scale);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, cw, ch);

    ctx.lineWidth = Math.max(2, 8 * scale); ctx.strokeStyle = "#3EE0C2"; ctx.lineCap = "round";
    [[11,13], [13,15], [12,14], [14,16], [11,12]].forEach(([i, j]) => {
      if (landmarks[i].visibility > 0.3 && landmarks[j].visibility > 0.3) {
        ctx.beginPath(); ctx.moveTo(landmarks[i].x * cw, landmarks[i].y * ch); ctx.lineTo(landmarks[j].x * cw, landmarks[j].y * ch); ctx.stroke();
      }
    });

    const wrist = landmarks[15].visibility > landmarks[16].visibility ? landmarks[15] : landmarks[16];
    const shoulder = landmarks[15].visibility > landmarks[16].visibility ? landmarks[11] : landmarks[12];

    if (stats.lastY === -1) {
      stats.lastY = wrist.y;
      stats.prevTime = videoTime;
      return;
    }
    const smoothedY = 0.4 * wrist.y + 0.6 * stats.lastY;
    const diff = smoothedY - stats.lastY;
    stats.lastY = smoothedY;
    const prevDiff = stats.prevDiff, prevTime = stats.prevTime;
    stats.prevDiff = diff;
    stats.prevTime = videoTime;

    const dx = wrist.x - shoulder.x;
    const dy = wrist.y - shoulder.y;
    const currentTilt = Math.abs(Math.atan2(dx, dy) * 180 / Math.PI);
    stats.tilt = currentTilt;

    if (videoTime < SKIP_SEC || videoTime > video.duration - SKIP_SEC) return;

    if (diff > 0.003) {
      stats.isMovingDown = true;
    } else if (stats.isMovingDown && diff < -0.001) {
      // 押し込みの底（差分が正から負に変わった瞬間）の時刻を、前後2コマの直線補間で求める。
      // コマ単位のままだと間隔が 1/30 秒刻みになり、テンポが 100 / 106 のように飛び飛びになる。
      let compTime = videoTime;
      if (prevDiff !== null && prevDiff > 0 && prevTime !== null) {
        compTime = prevTime + (videoTime - prevTime) * (prevDiff / (prevDiff - diff));
      }
      const compMs = compTime * 1000;
      const interval = stats.lastCompTime === null ? Infinity : compMs - stats.lastCompTime;

      if (interval > 400) {
        stats.compressions++;
        stats.tiltValues.push(currentTilt);
        if (stats.lastCompTime !== null) stats.bpmValues.push(60000 / interval);
        stats.lastCompTime = compMs;
      }
      stats.isMovingDown = false;
    }
  };

  const getMedian = (arr) => {
    if (arr.length === 0) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  };

  const finalizeAnalysis = () => {
    isAnalyzingRef.current = false;
    stopLoop();
    const video = videoRef.current;
    if (video) { video.onended = null; video.playbackRate = 1; }
    setProgress(100);
    setIsProcessing(false);
    const s = statsRef.current;
    // 判定は画面に出す数字（四捨五入後）で行う。丸める前で判定すると
    // 「100回/分」と表示しているのに 99.6 で NG になる、といった食い違いが起きる。
    const medianBpm = Math.round(getMedian(s.bpmValues));
    const medianTilt = Math.round(getMedian(s.tiltValues));

    // 圧迫をほとんど検出できなかったとき（人が映っていない・動画が短い等）は判定せず「計測を中断」へ。
    // データが無いと傾きの中央値が 0° になり、「20°以内＝姿勢は合格」と誤って判定されてしまう。
    if (s.compressions < MIN_COMPRESSIONS) {
      navigate('/result', { state: {
        mode: 'video_eval', isAborted: true, isFinished: false,
        scoreData: { compressions: s.compressions, medianBpm, medianTilt, isBpmOk: false, isTiltOk: false },
      } });
      return;
    }

    const scoreData = {
      compressions: s.compressions,
      medianBpm,
      medianTilt,
      isBpmOk: medianBpm >= 100 && medianBpm <= 120,
      isTiltOk: medianTilt <= 20
    };
    navigate('/result', { state: { mode: 'video_eval', scoreData, bpm: medianBpm, isFinished: true } });
  };

  return (
    <div style={{ minHeight: '100vh', background: 'var(--surface)', display: 'flex', flexDirection: 'column' }}>
      <header style={{ padding: '16px 20px', background: 'white', borderBottom: '2px solid #EEE', display: 'flex', alignItems: 'center', gap: '16px' }}>
        <button onClick={() => navigate('/')} className="circle-btn-std" style={{ width: '40px', height: '40px', background: '#F0F0F0', border: 'none' }}><ArrowLeft size={20} /></button>
        <h1 style={{ fontSize: '1.2rem', fontWeight: 900, margin: 0, color: 'var(--text-dark)' }}>ビデオ精密評価</h1>
      </header>

      <AnimatePresence>
        {showInstructions && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} style={{ position: 'fixed', inset: 0, background: 'white', zIndex: 2000, overflowY: 'auto', padding: '40px 24px 80px 24px', WebkitOverflowScrolling: 'touch', overscrollBehavior: 'none' }}>
            <div style={{ maxWidth: '500px', margin: '0 auto' }}>
              <header style={{ textAlign: 'center', marginBottom: '40px' }}>
                <div style={{ width: '64px', height: '64px', background: 'var(--secondary)', borderRadius: '20px', display: 'flex', alignItems: 'center', justifyContent: 'center', margin: '0 auto 16px' }}><Camera size={32} color="var(--primary)" /></div>
                <h1 style={{ fontSize: '1.5rem', fontWeight: 900 }}>解析のコツ</h1>
              </header>

              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', marginBottom: '40px' }}>
                <div style={{ background: '#F8F9FA', padding: '24px', borderRadius: '24px', display: 'flex', flexDirection: 'column', gap: '16px' }}>
                  <div style={{ display: 'flex', gap: '16px', alignItems: 'center', marginBottom: '12px' }}>
                    <User2 color="var(--primary)" size={28} />
                    <h4 style={{ margin: 0, fontSize: '1rem', fontWeight: 900 }}>① 真横から全身を写してください</h4>
                  </div>
                  <div style={{
                    position: 'relative',
                    width: '180px',
                    margin: '0 auto',
                    aspectRatio: '9/19.5',
                    background: '#1a1a1a',
                    borderRadius: '30px',
                    boxShadow: '0 20px 40px rgba(0,0,0,0.2), inset 0 0 0 2px #444, inset 0 0 0 4px #111',
                    boxSizing: 'border-box'
                  }}>
                    <div style={{
                      position: 'absolute',
                      top: '8px',
                      left: '8px',
                      right: '8px',
                      bottom: '8px',
                      background: '#000',
                      borderRadius: '22px',
                      overflow: 'hidden',
                      display: 'flex',
                      flexDirection: 'column',
                      isolation: 'isolate',
                      transform: 'translateZ(0)',
                      WebkitMaskImage: '-webkit-radial-gradient(white, black)'
                    }}>
                      {/* ダイナミックアイランド */}
                      <div style={{
                        position: 'absolute',
                        top: '8px',
                        left: '50%',
                        transform: 'translateX(-50%)',
                        width: '32%',
                        height: '16px',
                        background: '#000',
                        borderRadius: '12px',
                        zIndex: 10
                      }}></div>
                      {/* カメラUI 上部 */}
                      <div style={{ flexShrink: 0, height: '44px', background: 'rgba(0,0,0,0.4)', zIndex: 5, display: 'flex', justifyContent: 'center', alignItems: 'flex-end', paddingBottom: '6px', boxSizing: 'border-box' }}>
                         <div style={{ color: 'white', fontSize: '10px', fontWeight: 'bold' }}>00:00:00</div>
                      </div>
                      {/* プレビュー画面 */}
                      <div style={{ flex: 1, position: 'relative', overflow: 'hidden', background: '#fff' }}>
                        <img src={`${import.meta.env.BASE_URL}images/cpr_illustration_v3.png`} fetchPriority="high" alt="真横からの撮影例" style={{
                          width: '100%', 
                          height: '100%', 
                          objectFit: 'cover',
                          objectPosition: 'center 45%',
                          transform: 'scale(1.3)'
                        }} />
                        {/* ピント枠 */}
                        <div style={{ position: 'absolute', top: '50%', left: '50%', transform: 'translate(-50%, -50%)', width: '80px', height: '80px', border: '1px solid rgba(255,204,0,0.8)', boxSizing: 'border-box' }}>
                          <div style={{ position: 'absolute', top: '-5px', left: '50%', transform: 'translateX(-50%)', width: '2px', height: '10px', background: 'rgba(255,204,0,0.8)' }}></div>
                          <div style={{ position: 'absolute', bottom: '-5px', left: '50%', transform: 'translateX(-50%)', width: '2px', height: '10px', background: 'rgba(255,204,0,0.8)' }}></div>
                          <div style={{ position: 'absolute', left: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '2px', background: 'rgba(255,204,0,0.8)' }}></div>
                          <div style={{ position: 'absolute', right: '-5px', top: '50%', transform: 'translateY(-50%)', width: '10px', height: '2px', background: 'rgba(255,204,0,0.8)' }}></div>
                        </div>
                      </div>
                      {/* カメラUI 下部 */}
                      <div style={{ flexShrink: 0, height: '60px', background: 'rgba(0,0,0,0.8)', zIndex: 5, display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
                        {/* シャッターボタン */}
                        <div style={{ width: '40px', height: '40px', borderRadius: '50%', border: '2px solid white', display: 'flex', justifyContent: 'center', alignItems: 'center', boxSizing: 'border-box' }}>
                          <div style={{ width: '32px', height: '32px', borderRadius: '50%', background: 'white' }}></div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <div style={{ background: '#F8F9FA', padding: '24px', borderRadius: '24px', display: 'flex', gap: '16px', alignItems: 'center' }}>
                  <Clock color="var(--primary)" size={28} />
                  <h4 style={{ margin: 0, fontSize: '1rem', fontWeight: 900 }}>② 動画は20秒程度が推奨です</h4>
                </div>
                <div style={{ background: '#FFF0F3', padding: '24px', borderRadius: '24px', display: 'flex', gap: '16px', border: '2px solid #FFD1DC' }}>
                  <AlertCircle color="var(--primary)" size={28} style={{ flexShrink: 0 }} />
                  <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 'bold', color: '#333', lineHeight: 1.5 }}>
                    撮影環境（距離など）によっては正しく測定出来ない場合があります。その場合はもう一度撮影してみてください。
                  </p>
                </div>
              </div>

              <button onClick={() => setShowInstructions(false)} className="btn-pop" style={{ width: '100%', padding: '18px', fontSize: '1.1rem' }}>
                確認しました
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <main style={{ flex: 1, position: 'relative', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', padding: '20px' }}>
        <div style={{ position: 'relative', width: '100%', maxWidth: '800px', aspectRatio: '16/9', background: '#000', borderRadius: '24px', overflow: 'hidden' }}>
          {videoSrc ? (
            <>
              {/* 注意: src に「#t=0.001」を付けてはいけない。iPhone の Safari は Blob URL に
                  この指定が付くと読み込めず、コード4（形式に未対応）になる。
                  先頭の1コマは、動画の情報が読めた時点で 0.001 秒へ移動して表示する。 */}
              <video ref={videoRef} src={videoSrc} style={{ width: '100%', height: '100%', objectFit: 'contain' }} playsInline muted preload="auto"
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget;
                  if (!isAnalyzingRef.current && v.currentTime === 0) {
                    try { v.currentTime = 0.001; } catch { /* 表示のための移動なので失敗しても続行 */ }
                  }
                }}
                onError={(e) => setVideoError(`この動画を読み込めませんでした（コード${e.currentTarget.error?.code ?? '-'}・${fileInfoRef.current}）。もう一度「動画を選択」から選び直してください`)} />
              <canvas ref={canvasRef} style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'contain', pointerEvents: 'none' }} />
              
              {!isModelLoaded && (
                <div style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.7)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'white', zIndex: 10, padding: '16px', textAlign: 'center' }}>
                  {modelFailed ? (
                    <>
                      <AlertCircle size={44} color="#FCA5A5" style={{ marginBottom: '12px' }} />
                      <p style={{ fontWeight: 900, fontSize: '1.1rem', marginBottom: '8px' }}>AIモデルを読み込めませんでした</p>
                      <p style={{ fontSize: '0.85rem', opacity: 0.85, marginBottom: '14px' }}>通信状況を確認して、もう一度お試しください</p>
                      <button className="btn-pop" onClick={loadModel} style={{ fontSize: '1rem', padding: '10px 22px' }}>
                        <RotateCcw size={18} /> もう一度読み込む
                      </button>
                    </>
                  ) : (
                    <>
                      <Loader2 className="spinning" size={48} style={{ marginBottom: '16px' }} />
                      <p style={{ fontWeight: 900, fontSize: '1.2rem', marginBottom: '8px' }}>AIモデルを準備中...</p>
                      <p style={{ fontSize: '0.9rem', opacity: 0.8 }}>そのままお待ちください</p>
                    </>
                  )}
                </div>
              )}

              {videoError && !isProcessing && (
                <div role="alert" style={{ position: 'absolute', inset: 0, background: 'rgba(0,0,0,0.75)', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'white', zIndex: 15, padding: '20px', textAlign: 'center', gap: '10px' }}>
                  <AlertCircle size={36} color="#FCA5A5" />
                  <p style={{ fontWeight: 900, fontSize: '0.95rem', lineHeight: 1.6, margin: 0 }}>{videoError}</p>
                </div>
              )}

              {isProcessing && (
                <div style={{ position: 'absolute', bottom: '20px', left: '20px', right: '20px', zIndex: 20 }}>
                  <div style={{ height: '8px', background: 'rgba(255,255,255,0.2)', borderRadius: '4px', overflow: 'hidden', marginBottom: '8px' }}>
                    {/* 幅ではなく transform で伸ばす。推論でメインスレッドが詰まっていても滑らかに動く */}
                    <div style={{ width: '100%', height: '100%', background: 'var(--secondary)', transformOrigin: 'left center', transform: `scaleX(${progress / 100})`, transition: 'transform 0.25s linear' }} />
                  </div>
                  <div style={{ color: 'white', fontSize: '0.75rem', fontWeight: 900, textAlign: 'center' }}>解析中: {Math.round(progress)}%</div>
                </div>
              )}
            </>
          ) : (
            <div style={{ height: '100%', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', color: 'white' }}>
              <Activity size={40} color="var(--secondary)" style={{ marginBottom: '16px' }} />
              <p style={{ fontWeight: 900 }}>動画を選択してください</p>
            </div>
          )}
        </div>

        <div style={{ width: '100%', maxWidth: '800px', marginTop: '24px', display: 'flex', gap: '12px', justifyContent: 'center' }}>
          <input type="file" accept="video/*" ref={inputRef} onChange={handleFileChange} style={{ display: 'none' }} />
          <button className="btn-pop secondary" onClick={() => inputRef.current.click()} disabled={isProcessing} style={isProcessing ? { opacity: 0.5, cursor: 'not-allowed' } : {}}>動画を選択</button>
          {videoSrc && !isProcessing && (
            isModelLoaded ? (
              <button className="btn-pop" onClick={startAnalysis}>解析を開始</button>
            ) : modelFailed ? null : (   // 失敗時の再読み込みボタンは動画の上に出している
              <button className="btn-pop" style={{ opacity: 0.6, cursor: 'not-allowed' }} disabled>
                <Loader2 className="spinning" size={20} style={{ display: 'inline-block', verticalAlign: 'middle', marginRight: '8px' }} />
                AI準備中...
              </button>
            )
          )}
        </div>

        <div style={{ width: '100%', maxWidth: '800px', marginTop: '20px', background: 'white', padding: '16px', borderRadius: '16px', border: '2px solid #EEE', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
          <div style={{ fontSize: '0.8rem', fontWeight: 900 }}>現在の傾き: {debugData.tilt}°</div>
          <div style={{ fontSize: '0.8rem', fontWeight: 900 }}>圧迫回数: {debugData.compressions}回</div>
        </div>

      </main>
    </div>
  );
};

export default VideoEvaluation;
