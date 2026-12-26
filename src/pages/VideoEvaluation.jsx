import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Camera, ArrowLeft, AlertCircle, Loader2, Activity, User2, Clock, RotateCcw } from 'lucide-react';
import { AnimatePresence, motion } from 'framer-motion';
import { analyzeRhythm, checkEvenness } from '../lib/videoRhythm.js';
import { IS_SYMPOSIUM } from '../edition.js';
import { globalPoseLandmarker, poseEngine, poseDelegate, workerFailReason, isAIReady, preloadAIModel, nextDetectTs, nowMs, nextRunId, setPoseWorkerListener, postToPoseWorker, restartPoseEngine, getAiLoadStartedAt, WORKER_TIMEOUT } from '../lib/poseModel.js';

// ── 解析の設定 ────────────────────────────────────────────────────────────────
const SLOW_LOAD_MS   = 20000; // AI の準備がこれより長いとき、読み込み直せることを知らせる
const SLOW_FINISH_MS = 30000; // 映像が終わってからこれより長くかかるとき、同じく知らせる
const UI_UPDATE_MS   = 250;   // 進捗・傾き・回数の画面更新は 1 秒に 4 回まで
const LIVE_RHYTHM_MS = 1000;  // 解析中の回数を、動きの周期から出し直す間隔
const OVERLAY_MAX_PX = 720;   // 骨格を描く透明キャンバスの長辺の上限（4K 動画でも表示には十分）
const SKIP_SEC       = 3;     // 動画の最初と最後の 3 秒は数えない（構え・片付け）
const WARMUP_SEC     = 1.0;   // 数え始める 1 秒前から解析する。手首の動きのならし（平滑化）を、
                               // 数える区間に入る前に済ませるため
const SHORT_VIDEO_SEC = 10;  // これより短い動画は、数える区間が 4 秒に足りずリズムを読み取れない
const TILT_IMPOSSIBLE = 60;  // 圧迫中にはありえない腕の角度。動画が横倒し等とみなして姿勢を判定しない
const MIN_COMPRESSIONS = 5;   // これ未満しか圧迫を検出できなければ「計測できなかった」として扱う
// 回数・テンポの数え方（結果画面に出す値）
//   'period' … 数える区間全体の上下の動きの周期から出す（見落としてもテンポが半分にならない）
//   'legacy' … 手首の上下の向きが変わった瞬間を 1 コマずつ数える（2026年12月までの方法）
// 元に戻すときは、ここを 'legacy' にしてデプロイする（版ごとに選べる）。
// 確認用: URL に ?rhythm=old を付けると、デプロイし直さなくてもその場で 'legacy' になる
//   例 https://inuyama119.github.io/CPR-app/?rhythm=old
const RHYTHM_METHOD = IS_SYMPOSIUM ? 'period' : 'period';
const isPeriodRhythm = () => {
  try { if (new URLSearchParams(window.location.search).get('rhythm') === 'old') return false; } catch { /* 読めなければ設定どおり */ }
  return RHYTHM_METHOD === 'period';
};
const SAMPLE_SEC     = 1 / 15; // 解析の間隔（動画の時間で）。30fps 動画なら 1コマおき
                               // 6本の測定用動画で、全コマ解析とほぼ同じ回数・テンポになることを確認済み

// ── 解析の流れ（両方式共通）────────────────────────────────────────────────────
// 動画は通常の速さで流し、SAMPLE_SEC ごとにコマを AI へ渡す。
//   'worker' … コマを小さく写し取ってワーカーへ送る。推論はワーカーが順番に処理する。
//              推論が追いつかない端末（iPhone の一部など）では、処理待ちが一定までたまったら
//              そこから先のコマは送らず、映像はそのまま流す。再生を終えたら、送らなかった所から
//              続きを流し直して解析する（同じ流れのまま続けるので、AI の追跡が途切れない）。
//   'main'   … 画面側でその場で推論する（ワーカーを使えない端末。iPhone の一部など）。
//              再生中は休みながら推論して、骨格の線と暫定の回数を出すだけにする（結果には使わない）。
//              再生を終えたら、「結果をまとめています」の裏で数える区間をもう一度流し直し、
//              すべてのコマを順番に解析する（解析が間に合う速さで流す）。
// どちらも、抜けたコマは再生を終えてから戻って解析し（仕上げ）、最後に時刻順に並べて数え直す。
const CAPTURE_MAX_PX = 480;   // 写し取るコマの長辺（AI の入力は 256 程度なので十分。メモリを抑える）
const PLAY_MAX_PENDING = 60;  // ワーカー方式の再生中: 処理待ちがこれだけたまったら（約4秒分）、そこから先のコマは送らない
                              // （映像は止めない。続きは再生後に流し直して解析する。メモリも守れる）
const REPLAY_MAX_PENDING = 3; // 流し直し中: 処理待ちがこれだけあれば送らずに待つ（取りこぼしが続けば流す速さを下げる）
const FINISH_STUCK_MS = 15000; // これだけ AI の結果が返らなければ「AI が止まった」とみなして作り直す
const SKELETON_MAX_LAG_SEC = 1.0;   // 骨格の線を重ねる、映像と解析の時刻のずれの上限
const ERROR_STREAK_MAX = 5;   // 推論がこの回数続けて失敗したら「AI が止まった」とみなして作り直す
const FILL_MAX_FRAMES = 90;   // 再生中に取りこぼした所を、再生後に戻って解析し直す上限（約6秒分。ワーカー方式）
const FILL_MAX_FRAMES_MAIN = 1800;  // 同じく画面側の方式の上限（2分ぶん）。この方式は再生中に抜けるのが普通なので広く取る
const FILL_LEADIN     = 4;    // 解析し直す所の手前から何コマ前を助走として流すか（結果には使わない）
const FILL_JOIN_SEC   = 1.0;  // 解析し直す所どうしがこれより近ければ、助走を入れずに続けて流す
const RATE_STEPS     = [1, 0.75, 0.6, 0.5, 0.4, 0.33, 0.25, 0.2];  // 流し直すときの速さの段
const MAIN_REST_RATIO = 0.5;  // 画面側の方式: 推論にかかった時間の半分は休む（画面の動きや操作が固まらないように）

// ── 「この結果は参考値です」と添える基準 ─────────────────────────────────────────
// 数える区間（最初と最後の3秒を除く）について判定する。数値は測定用の動画7本で確認して決めた。
const Q_MAX_GAP_SEC   = 0.5;  // ① 一度に 0.5 秒（120回/分の圧迫1回分）以上、解析が抜けた
const Q_MISSING_RATIO = 0.1;  // ① または、数える区間の 1 割以上を解析できなかった
const Q_POSE_RATIO    = 0.8;  // ② 体の位置を見つけられたコマが 8 割未満
const Q_COUNT_RATIO   = 0.8;  // ③ 数えた回数が、テンポと時間から見込まれる回数の 8 割未満

// 時間がかかっているときの案内。since（省くと表示の条件がそろった時）から afterMs たつまでは何も出さない
const ReloadNotice = ({ since, afterMs = 0, title, text }) => {
  const [show, setShow] = useState(afterMs <= 0);
  useEffect(() => {
    if (afterMs <= 0) return undefined;
    const id = setTimeout(() => setShow(true), Math.max(0, afterMs - (since ? nowMs() - since : 0)));
    return () => clearTimeout(id);
  }, [since, afterMs]);
  if (!show) return null;
  return (
    <div role="status" style={{ width: '100%', maxWidth: '800px', marginTop: '16px', background: '#FFF7E6', border: '2px solid #F5B94A', borderRadius: '16px', padding: '14px 16px', color: '#92400E', textAlign: 'center' }}>
      <p style={{ margin: '0 0 4px', fontWeight: 900, fontSize: '0.95rem' }}>{title}</p>
      <p style={{ margin: '0 0 12px', fontWeight: 700, fontSize: '0.8rem', lineHeight: 1.6, textAlign: 'left' }}>{text}</p>
      <button className="btn-pop secondary" onClick={() => window.location.reload()} style={{ fontSize: '0.95rem', padding: '10px 20px' }}>
        <RotateCcw size={18} /> 読み込み直す
      </button>
    </div>
  );
};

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
  const [isModelLoaded, setIsModelLoaded] = useState(isAIReady());
  const [modelFailed, setModelFailed] = useState(false);
  const [videoError, setVideoError] = useState(null);   // 動画を読み込めない・再生できないときの案内
  const [progress, setProgress] = useState(0);
  const [debugData, setDebugData] = useState({ tilt: 0, compressions: 0 });
  const [isShortVideo, setIsShortVideo] = useState(false);
  const [showInstructions, setShowInstructions] = useState(true);
  const [finishing, setFinishing] = useState(false);   // 再生は終わり、残りのコマを解析中（ワーカー方式）
  const [finishInfo, setFinishInfo] = useState({ pct: 0 });   // 仕上げ中の進み具合

  const newStats = () => ({
    tiltValues: [], allTilts: [], bpmValues: [], lastY: -1, prevDiff: null, prevTime: null,
    isMovingDown: false, lastCompTime: null, compressions: 0, tilt: 0,
    // 結果の確かさを測るための記録（数える区間だけ）
    q: { samples: 0, detected: 0, prevT: null, firstT: null, maxGap: 0, maxGapAt: null, missing: 0 },
  });
  const statsRef = useRef(newStats());
  const isAnalyzingRef = useRef(false);
  const fileInfoRef = useRef('');   // 選んだ動画の形式・サイズ（エラー表示用）
  // 解析の進み具合の記録
  const newPerf = () => ({
    procEma: 0, lastDetectEnd: 0, lastMediaTime: -1, lastSeenTime: -1, frameSec: 1 / 30, lastUi: 0, lastFrameAt: 0, startAt: 0,
    cap: null, capCtx: null, pending: 0, captureDone: false, fillDone: false, finishTimer: null, lastResultAt: 0, overlayCleared: false,
    capturedTimes: [], results: [], seg: 0, filled: 0, lastProgressAt: 0, errStreak: 0, replaying: false, replaySeg: 0, wideFill: false, cutFrom: null, dropped: 0,
    // 解析の進み具合: 送ったコマ（sent）と結果が返ったコマ（received）。仕上げ中は、解析し直す分も足した
    // 全体（finishTotal）に対する received の割合を出す（再生中の進捗から途切れずに続く）
    sent: 0, received: 0, finishTotal: 0, finishPct: 0,
    // 解析中の回数の表示用: 再生中に返ってきた結果（両方式とも。結果の集計には使わない）と、最後に出した回数
    liveResults: [], liveAt: 0, liveCount: null,
  });
  const perfRef = useRef(newPerf());

  const loadModel = async () => {
    setModelFailed(false);
    const ok = await preloadAIModel();
    if (ok && isAIReady()) setIsModelLoaded(true);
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
    clearTimeout(perfRef.current.finishTimer);
    perfRef.current.finishTimer = null;
    if (v) v.onpause = null;
  };

  // ワーカー方式: 今の回の処理待ちのコマを捨ててもらう（中止・選び直し・画面を離れたとき）
  const cancelWorkerRun = () => {
    if (poseEngine === 'worker') postToPoseWorker({ type: 'cancel', runId: runIdRef.current });
  };

  // 骨格の線を消す（体を見失ったとき・動画を選び直したとき・解析し直すとき）
  const clearOverlay = () => {
    const c = canvasRef.current;
    if (c && c.width > 0) c.getContext('2d').clearRect(0, 0, c.width, c.height);
    perfRef.current.overlayCleared = true;
  };

  useEffect(() => {
    let alive = true;
    if (!isAIReady()) {
      preloadAIModel().then((ok) => {
        if (!alive) return;
        if (ok && isAIReady()) setIsModelLoaded(true);
        else setModelFailed(true);
      });
    }
    return () => { alive = false; isAnalyzingRef.current = false; stopLoop(); cancelWorkerRun(); };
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
      const perf = perfRef.current;
      // 再生を終えて仕上げ中のとき（流し直し中を除く）は再開しない
      if (document.visibilityState === 'visible' && isAnalyzingRef.current && v && v.paused && !v.ended
        && (!perf.captureDone || perf.replaying)) {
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
      cancelWorkerRun();
      clearOverlay();
      setIsProcessing(false);
      setFinishing(false);
      setVideoError(null);
      setIsShortVideo(false);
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
    if (!videoRef.current || !isAIReady()) return;
    const useWorker = poseEngine === 'worker';   // false = 画面側の方式（'main'）
    setIsProcessing(true);
    setFinishing(false);
    isAnalyzingRef.current = true;
    const runId = nextRunId();
    runIdRef.current = runId;
    statsRef.current = newStats();
    perfRef.current = newPerf();
    clearOverlay();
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

    if (useWorker) {
      // コマを写し取る小さなキャンバス（縦横比は動画のまま）
      const scale = Math.min(1, CAPTURE_MAX_PX / Math.max(video.videoWidth || 1, video.videoHeight || 1));
      const cap = new OffscreenCanvas(Math.max(1, Math.round(video.videoWidth * scale)), Math.max(1, Math.round(video.videoHeight * scale)));
      perfRef.current.cap = cap;
      perfRef.current.capCtx = cap.getContext('2d');
      // 写し取りの初回は準備（描画の下ごしらえ）で時間がかかり、その間も動画は進んでしまう。
      // 再生を始める前に止まっている今のコマで1回済ませておく（このコマは捨てる）
      try {
        perfRef.current.capCtx.drawImage(video, 0, 0, cap.width, cap.height);
        cap.transferToImageBitmap().close();
      } catch { /* 準備の失敗は解析に影響しない */ }
    } else {
      // この動画でも 1 回ウォームアップ推論しておく（GPU パイプラインを完全に温める）
      try {
        globalPoseLandmarker.detectForVideo(video, nextDetectTs(nowMs()));
      } catch { /* ウォームアップの失敗は解析に影響しない */ }
    }
    // 終了の判定。iPhone の Safari は撮影した動画を最後のコマまで再生しても ended を出さずに
    // 止まることがある（記録上の長さが最後のコマより少し長い）。そこで次のどれかで終わりとみなす:
    //   ・ended が来た
    //   ・終わりの 0.5 秒以内で一時停止した
    //   ・終わりの 1 秒以内で、1.5 秒以上新しいコマが来ない（画面が表示中のときだけ）
    // 途中での一時停止（画面ロックなど）は終わりとみなさず、画面に戻ったときに再開する。
    // 最後の 3 秒は回数に数えないので、少し手前で終えても結果は変わらない。
    const finishIfDone = () => {
      if (!isAnalyzingRef.current || videoRef.current !== video || perfRef.current.captureDone) return;
      // 再生中に AI の結果が長く返ってこない（ワーカーが止まった）
      const pf = perfRef.current;
      if (pf.pending > 0 && nowMs() - pf.lastProgressAt > FINISH_STUCK_MS) {
        engineFailed('再生中に結果が返らない');
        return;
      }
      const dur = video.duration;
      if (!isFinite(dur) || dur <= 0) return;
      const pos = Math.max(video.currentTime, perfRef.current.lastMediaTime);
      const stalled = nowMs() - (perfRef.current.lastFrameAt || 0) > 1500;
      if (video.ended
        || (video.paused && pos >= dur - 0.5)
        || (stalled && pos >= dur - 1.0 && document.visibilityState === 'visible')) {
        endCapture();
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
        captureFrame(meta.mediaTime, runId);
        if (!isAnalyzingRef.current || perfRef.current.captureDone) return;   // 今のコマで解析（写し取り）が終わった
        loopRef.current = { kind: 'vfc', id: video.requestVideoFrameCallback(onFrame) };
      };
      loopRef.current = { kind: 'vfc', id: video.requestVideoFrameCallback(onFrame) };
    } else {
      const onTick = () => {
        if (!isAnalyzingRef.current) return;
        captureFrame(video.currentTime, runId);
        if (!isAnalyzingRef.current || perfRef.current.captureDone) return;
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
      const st = `状態: 読込${watchedVideo.readyState}・再生${watchedVideo.paused ? '停止' : '中'}・位置${watchedVideo.currentTime.toFixed(1)}秒・幅${watchedVideo.videoWidth}・${typeof watchedVideo.requestVideoFrameCallback === 'function' ? 'VFC' : 'RAF'}・${useWorker ? 'W' : 'M'}`;
      isAnalyzingRef.current = false;
      stopLoop();
      cancelWorkerRun();
      watchedVideo.onended = null;
      watchedVideo.pause();
      setIsProcessing(false);
      setVideoError(`解析が始まりませんでした。もう一度「解析を開始」を押してください（${st}）`);
    }, 5000);
  };

  // ── 結果の確かさの記録（両方式共通）──────────────────────────────────────────
  const inCountWindow = (t) => {
    const dur = videoRef.current?.duration;
    return isFinite(dur) && t >= SKIP_SEC && t <= dur - SKIP_SEC;
  };
  // 解析するコマを取った（数える区間だけ記録）。抜けた時間を足し込む
  const trackSample = (t) => {
    if (!inCountWindow(t)) return;
    const q = statsRef.current.q;
    const gap = t - (q.prevT ?? SKIP_SEC);   // 区間の始まりから最初のコマまでの抜けも数える
    if (gap > SAMPLE_SEC * 1.5) q.missing += gap - SAMPLE_SEC;
    if (gap > q.maxGap) { q.maxGap = gap; q.maxGapAt = t; }
    if (q.firstT === null) q.firstT = t;
    q.prevT = t;
    q.samples += 1;
  };
  // そのコマで体の位置を見つけられたか
  const trackPose = (t, found) => {
    if (found && inCountWindow(t)) statsRef.current.q.detected += 1;
  };

  // 進捗・傾き・回数の画面表示（間引いて更新する）
  const updateUi = (mediaTime, force = false) => {
    const perf = perfRef.current;
    const video = videoRef.current;
    const now = nowMs();
    if (!force && now - perf.lastUi < UI_UPDATE_MS) return;
    perf.lastUi = now;
    const duration = video && isFinite(video.duration) ? video.duration : 0;
    const span = duration - SKIP_SEC - perf.startAt;
    setProgress(span > 0 ? Math.max(0, Math.min(100, ((mediaTime - perf.startAt) / span) * 100)) : 100);
    const s = statsRef.current;
    setDebugData({ tilt: Math.round(s.tilt), compressions: liveCompressions(mediaTime), ms: Math.round(perf.procEma) });
  };

  // 解析中に出す回数。結果画面と同じく、それまでの動きの周期から数える（1 秒ごとに出し直す）。
  // 周期を見つけるには数える区間が 4 秒要るので、それまでは null（「計測中」と出す）。
  // 繰り返しがはっきりしない間は、1コマずつ数えた回数を出す。数える区間は延びる一方なので、出す回数は減らさない
  const liveCompressions = (mediaTime) => {
    const perf = perfRef.current;
    const s = statsRef.current;
    if (!isPeriodRhythm()) return s.compressions;
    const now = nowMs();
    if (perf.liveAt && now - perf.liveAt < LIVE_RHYTHM_MS) return perf.liveCount;
    perf.liveAt = now;
    const video = videoRef.current;
    const end = video && isFinite(video.duration) ? Math.min(mediaTime, video.duration - SKIP_SEC) : mediaTime;
    let count = null;
    if (end - SKIP_SEC >= 4) {
      const r = analyzeRhythm(perf.liveResults, SKIP_SEC, end);
      count = r.ok ? r.count : s.compressions;
    }
    if (count !== null) perf.liveCount = Math.max(perf.liveCount ?? 0, count);
    return perf.liveCount;
  };

  // ── 再生中: 1コマを AI へ渡す ─────────────────────────────────────────────────
  // ワーカー方式はここで推論しない（重い処理をしない）ので、動画は通常の速さのまま止まらずに流れる。
  // 画面側の方式はここで推論するが、再生の速さは変えない（間に合わないコマは抜け、再生後に解析する）。
  // どちらも映像は止めない（推論が追いつかない分は抜き、再生後に解析する）。
  const captureFrame = (mediaTime, runId) => {
    const video = videoRef.current;
    const perf = perfRef.current;
    const onMain = poseEngine !== 'worker';
    if (!video || perf.captureDone || (!onMain && !perf.capCtx) || video.readyState < 2 || video.videoWidth === 0) return;
    if (mediaTime <= perf.lastSeenTime) return;            // 同じコマ
    const seenGap = perf.lastSeenTime >= 0 ? mediaTime - perf.lastSeenTime : 0;
    if (seenGap > 1 / 240) perf.frameSec = Math.min(perf.frameSec, seenGap);
    perf.lastSeenTime = mediaTime;
    perf.lastFrameAt = nowMs();

    const sinceLast = perf.lastMediaTime >= 0 ? mediaTime - perf.lastMediaTime : Infinity;
    if (sinceLast < SAMPLE_SEC - perf.frameSec * 0.5) return;
    // 画面側の方式: 前の推論のあと少し休む（このコマは抜け、再生後に解析する）
    if (onMain && perf.procEma > 0 && nowMs() - perf.lastDetectEnd < perf.procEma * MAIN_REST_RATIO) return;
    perf.lastMediaTime = mediaTime;
    trackSample(mediaTime);

    // ワーカー方式: 推論が追いつかず処理待ちがたまったら、ここから先は送らない（再生後に続きを解析する）。
    // 途中を飛び飛びに抜くと、後で補った結果と追跡の流れが混ざって回数がずれるので、まとめて後に回す
    // 画面側の方式は、再生中の結果を表示だけに使う（休みながらで抜けが多いので、仕上げで流し直して数える）
    if (!onMain && perf.cutFrom === null && perf.pending >= PLAY_MAX_PENDING) {
      perf.cutFrom = perf.capturedTimes.length ? perf.capturedTimes[perf.capturedTimes.length - 1] : perf.startAt;
    }
    if (!onMain && perf.cutFrom !== null) perf.dropped += 1;
    else if (sendFrame(video, runId, mediaTime, 0, !onMain) && !onMain) perf.capturedTimes.push(mediaTime);

    const duration = isFinite(video.duration) ? video.duration : 0;
    if (duration > 0 && mediaTime >= duration - SKIP_SEC) endCapture();
  };

  // AI が止まった: 解析を中止して知らせ、AI を作り直す（作り直せたら「解析を開始」がまた押せる）
  const engineFailed = (why) => {
    if (!isAnalyzingRef.current) return;
    console.warn('AI が止まったため作り直します:', why);
    isAnalyzingRef.current = false;
    stopLoop();
    cancelWorkerRun();
    videoRef.current?.pause();
    setIsProcessing(false);
    setFinishing(false);
    setVideoError('AIの処理が止まったため、準備し直しています。準備ができたら「解析を開始」をもう一度押してください');
    setIsModelLoaded(false);
    setModelFailed(false);
    restartPoseEngine().then((ok) => {
      if (ok && isAIReady()) setIsModelLoaded(true);
      else setModelFailed(true);
    });
  };

  // 今のコマを小さく写し取ってワーカーへ送る。seg は区切り（0 = 再生中、1〜 = 後から解析し直す所）、
  // keep = false は助走用のコマ（結果に使わない）
  const sendFrame = (video, runId, t, seg, keep) => {
    const perf = perfRef.current;
    if (poseEngine !== 'worker') {
      // 画面側の方式: 今表示しているコマをそのまま推論する（結果は onWorkerResult にすぐ届く）
      const t0 = nowMs();
      perf.pending += 1;
      perf.sent += 1;
      postToPoseWorker({ type: 'frame', runId, seg, keep, t, source: video });
      const ms = nowMs() - t0;
      perf.procEma = perf.procEma ? 0.8 * perf.procEma + 0.2 * ms : ms;
      perf.lastDetectEnd = nowMs();
      return true;
    }
    const { cap, capCtx } = perf;
    try {
      capCtx.drawImage(video, 0, 0, cap.width, cap.height);
      const bitmap = cap.transferToImageBitmap();
      if (perf.pending === 0) perf.lastProgressAt = nowMs();   // 待ちが無い状態から送ったときを起点にする
      perf.pending += 1;
      perf.sent += 1;
      postToPoseWorker({ type: 'frame', runId, seg, keep, t, bitmap }, [bitmap]);
      return true;
    } catch (e) {
      console.warn('コマの写し取りに失敗', e);
      return false;
    }
  };

  // 再生中に端末が一瞬止まって写し取れなかった所を探す（数える区間とその少し手前）
  const findGaps = (endAt) => {
    const perf = perfRef.current;
    const from = Math.max(perf.startAt, SKIP_SEC - 0.5);
    const ranges = [];
    let prev = null;
    for (const t of [...perf.capturedTimes, endAt]) {
      if (t < from) { prev = t; continue; }
      const a = prev ?? from;
      if (t - a > SAMPLE_SEC * 1.5) ranges.push([a, t]);
      prev = t;
    }
    return ranges;
  };

  // 動画の指定の時刻に移動して、そのコマが表示されるのを待つ
  const seekTo = (video, t) => new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; clearTimeout(timer); resolve(); } };
    const timer = setTimeout(finish, 2000);
    video.addEventListener('seeked', () => {
      if (typeof video.requestVideoFrameCallback === 'function') {
        video.requestVideoFrameCallback(() => finish());
        setTimeout(finish, 300);   // 止まった動画ではコマの通知が来ない端末もある
      } else {
        finish();
      }
    }, { once: true });
    video.currentTime = t;
  });

  // 取りこぼした所に戻って解析し直す（映像はすでに最後まで流し終えているので、見た目には影響しない）
  // どのコマを解析し直すかの一覧を作る（先に数が分かるので、仕上げ中の進み具合を正しく出せる）
  // 抜けは時刻順に解析する。近い抜けどうし（FILL_JOIN_SEC 以内）は同じ区切りのまま続けて流し、
  // 離れているときだけ区切りを変えて助走を入れる（画面側の方式は小さな抜けが多いので、助走の分を節約する）
  const planFill = (endAt) => {
    const perf = perfRef.current;
    const jobs = [];
    // 流し直したとき（画面側の方式・送るのをやめたワーカー方式）は、流し直せなかった場合も含めて上限を広く取る
    let budget = perf.wideFill ? FILL_MAX_FRAMES_MAIN : FILL_MAX_FRAMES;
    let lastX = -Infinity;
    let seg = perf.seg;
    for (const [a, b] of findGaps(endAt)) {
      if (budget <= 0) break;
      if (a - lastX > FILL_JOIN_SEC) {
        perf.seg += 1;
        seg = perf.seg;
        // 助走: 抜けの手前の数コマを流して、AI の追跡と平滑化を落ち着かせる（結果には使わない）
        for (let k = FILL_LEADIN; k >= 1; k--) {
          const x = a - k * SAMPLE_SEC;
          if (x >= perf.startAt) jobs.push({ x, keep: false, seg });
        }
      }
      for (let x = a + SAMPLE_SEC; x < b - SAMPLE_SEC * 0.5 && budget > 0; x += SAMPLE_SEC, budget--) {
        jobs.push({ x, keep: true, seg });
        lastX = x;
      }
    }
    return jobs;
  };

  const runFill = async (video, runId, jobs) => {
    const perf = perfRef.current;
    for (const { x, keep, seg } of jobs) {
      if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
      await seekTo(video, x);
      if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
      if (sendFrame(video, runId, x, seg, keep) && keep) perf.filled += 1;
      armFinishTimer();
    }
  };

  // 流し直しの仕上げ:
  // 画面側の方式は、数える区間をもう一度流し直し、すべてのコマを順番に解析する。
  // 抜けが多いときに抜けを1コマずつ戻って解析すると AI の追跡が途切れて回数やテンポがずれやすい。
  // 流し直せば、すべてのコマを続けて解析できる。数えるのは流し直した結果（と、その後に補った所）だけにする。
  // ワーカー方式で再生中に送るのをやめたときは、やめた所から続きだけを流す（cont）。
  // 速さは、再生中に測った推論の時間から、解析が間に合う段を選ぶ。取りこぼしが続けば一段下げる。
  // 流せなかったとき（低電力モードで再生を拒まれた等）は false を返す（抜けを1コマずつ解析して補う）。
  // cont のときは同じ区切り（0）のまま続けるので、再生中の結果と一続きの流れとして数えられる
  const replayAll = async (video, runId, from, endAt, cont = false) => {
    const perf = perfRef.current;
    const alive = () => isAnalyzingRef.current && runIdRef.current === runId;
    if (!cont) perf.seg += 1;
    const seg = cont ? 0 : perf.seg;
    await seekTo(video, cont ? from + SAMPLE_SEC * 0.5 : from);
    if (!alive()) return true;
    // 続きのときは、再生中にためたコマの解析が進むのを待ってから流す（たまったままだと速さを下げすぎる）
    while (cont && perf.pending > REPLAY_MAX_PENDING) {
      await new Promise((r) => setTimeout(r, 50));
      if (!alive()) return true;
      // 最後に結果が返ってから長く経った（AI が止まった）。再生中から止まっていた分も数える
      if (nowMs() - perf.lastProgressAt > FINISH_STUCK_MS && document.visibilityState === 'visible') {
        engineFailed('仕上げ中に結果が返らない');
        return true;
      }
    }
    // 画面側の方式は推論で画面も止まるので余裕を多めに取る。ワーカー方式は推論の時間だけ見ればよい
    const margin = poseEngine === 'worker' ? 0.9 : 0.65;
    const fit = perf.procEma > 0 ? (SAMPLE_SEC * 1000 * margin) / perf.procEma : 1;
    let rateIdx = RATE_STEPS.findIndex((r) => r <= fit);
    if (rateIdx < 0) rateIdx = RATE_STEPS.length - 1;
    video.playbackRate = RATE_STEPS[rateIdx];
    perf.replaying = true;
    try {
      await video.play();
    } catch (e) {
      console.warn('流し直しを始められませんでした', e);
      perf.replaying = false;
      video.playbackRate = 1;
      return false;
    }
    if (!cont) {
      perf.capturedTimes = [];
      perf.replaySeg = seg;
    }
    return new Promise((resolve) => {
      let last = cont ? from : -Infinity;
      let lastFrameAt = nowMs();
      let skipTimes = [];
      let lastChange = nowMs();
      let finished = false;
      const done = () => {
        if (finished) return;
        finished = true;
        clearInterval(watch);
        perf.replaying = false;
        video.pause();
        video.playbackRate = 1;
        resolve(true);
      };
      const step = (t) => {
        if (finished) return true;
        if (!alive()) { done(); return true; }
        lastFrameAt = nowMs();
        const since = t - last;
        if (since >= SAMPLE_SEC - perf.frameSec * 0.5) {
          // 取りこぼした（予定より 3/4 コマ以上遅れた、またはワーカーの処理待ちがたまっていて送れない）。
          // 1.5 秒以内に 2 回続いたら一段遅くする
          const busy = perf.pending >= REPLAY_MAX_PENDING;
          if (busy || (isFinite(last) && since > SAMPLE_SEC + perf.frameSec * 0.75)) {
            const now = nowMs();
            skipTimes = skipTimes.filter((x) => now - x < 1500);
            skipTimes.push(now);
            if (skipTimes.length >= 2 && now - lastChange > 1000 && rateIdx < RATE_STEPS.length - 1) {
              rateIdx += 1;
              video.playbackRate = RATE_STEPS[rateIdx];
              skipTimes = [];
              lastChange = now;
            }
          }
          if (busy) return t >= endAt || video.ended ? (done(), true) : false;   // 次のコマで送り直す
          last = t;
          if (sendFrame(video, runId, t, seg, true)) perf.capturedTimes.push(t);
          updateFinish();
          armFinishTimer();
        }
        if (t >= endAt || video.ended) { done(); return true; }
        return false;
      };
      // 終わりの見張り: iPhone は最後まで流しても ended を出さずに止まることがある。
      // 途中で止まったとき（画面ロックから戻った等）は再開する
      const watch = setInterval(() => {
        if (finished) return;
        if (!alive()) { done(); return; }
        const dur = isFinite(video.duration) ? video.duration : 0;
        const pos = Math.max(video.currentTime, last);
        const visible = document.visibilityState === 'visible';
        if (video.ended || (dur > 0 && pos >= dur - 1.0 && (video.paused || nowMs() - lastFrameAt > 1500))) { done(); return; }
        if (visible && video.paused) video.play().catch(() => {});
      }, 500);
      if (typeof video.requestVideoFrameCallback === 'function') {
        const onFrame = (_now, meta) => { if (!step(meta.mediaTime)) video.requestVideoFrameCallback(onFrame); };
        video.requestVideoFrameCallback(onFrame);
      } else {
        let prevT = -1;
        const onTick = () => {
          const t = video.currentTime;
          if (t !== prevT) { prevT = t; if (step(t)) return; }
          requestAnimationFrame(onTick);
        };
        requestAnimationFrame(onTick);
      }
    });
  };

  // 仕上げ中の進み具合を画面に出す
  const updateFinish = (force = false) => {
    const perf = perfRef.current;
    const now = nowMs();
    if (!force && now - perf.lastUi < UI_UPDATE_MS) return;
    perf.lastUi = now;
    // 補う数が後から分かって全体が増えても、表示は戻さない
    const raw = perf.finishTotal > 0 ? Math.min(100, (perf.received / perf.finishTotal) * 100) : 100;
    perf.finishPct = Math.max(perf.finishPct, raw);
    setFinishInfo({ pct: perf.finishPct });
  };

  // 数える区間の終わりまで流し終えた。抜けた所を解析し直し、残りのコマの結果がそろったら結果へ
  const endCapture = async () => {
    const perf = perfRef.current;
    if (perf.captureDone || !isAnalyzingRef.current) return;
    perf.captureDone = true;
    stopLoop();
    const video = videoRef.current;
    if (!video) return;
    video.onended = null;
    video.pause();
    const runId = runIdRef.current;
    const endAt = (isFinite(video.duration) ? video.duration : 0) - SKIP_SEC;
    if (poseEngine !== 'worker') {
      // 画面側の方式: 流し直してすべてのコマを解析する。進み具合はここから数え直す
      perf.wideFill = true;
      perf.received = 0;
      perf.finishTotal = Math.max(1, Math.round((endAt - perf.startAt) / SAMPLE_SEC) + 1);
      setFinishing(true);
      updateFinish(true);
      armFinishTimer();
      await replayAll(video, runId, perf.startAt, endAt);
      if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
    } else if (perf.cutFrom !== null && perf.cutFrom < endAt - SAMPLE_SEC) {
      // ワーカー方式で再生中に送るのをやめていた: その所から続きを流し直して解析する
      perf.wideFill = true;
      perf.finishTotal = perf.received + perf.pending + Math.max(1, Math.round((endAt - perf.cutFrom) / SAMPLE_SEC));
      setFinishing(true);
      updateFinish(true);
      armFinishTimer();
      await replayAll(video, runId, perf.cutFrom, endAt, true);
      if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
    }
    const jobs = planFill(endAt);
    perf.finishTotal = perf.received + perf.pending + jobs.length;
    setFinishing(true);
    updateFinish(true);
    armFinishTimer();
    await runFill(video, runId, jobs);
    if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
    perf.fillDone = true;
    if (perf.pending <= 0) finalizeAnalysis();
    else armFinishTimer();
  };

  // 仕上げ中に結果が返ってこなくなったら（ワーカーが止まった等）知らせる
  const armFinishTimer = () => {
    const perf = perfRef.current;
    clearTimeout(perf.finishTimer);
    const runId = runIdRef.current;
    perf.finishTimer = setTimeout(() => {
      if (!isAnalyzingRef.current || runIdRef.current !== runId) return;
      // 画面を離れている間は動画も AI も止まるので、止まったとはみなさない（戻ってから見張り直す）
      if (document.visibilityState !== 'visible') { armFinishTimer(); return; }
      engineFailed('仕上げ中に結果が返らない');
    }, FINISH_STUCK_MS);
  };

  const processFrame = (landmarks, videoTime, draw = true) => {
    const stats = statsRef.current;
    const canvas = canvasRef.current;
    const video = videoRef.current;
    if (!canvas || !video) return;
    const perf = perfRef.current;

    // 骨格を描くキャンバスは表示に足りる大きさに抑える（動画と同じ解像度にしない）。
    // 座標は 0〜1 の割合なので、縮めても位置はずれない。
    const scale = Math.min(1, OVERLAY_MAX_PX / Math.max(video.videoWidth, video.videoHeight));
    const cw = Math.round(video.videoWidth * scale);
    const ch = Math.round(video.videoHeight * scale);
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw; canvas.height = ch;
    }
    const ctx = canvas.getContext('2d');
    if (draw) {
      ctx.clearRect(0, 0, cw, ch);
      ctx.lineWidth = Math.max(2, 8 * scale); ctx.strokeStyle = "#3EE0C2"; ctx.lineCap = "round";
      [[11,13], [13,15], [12,14], [14,16], [11,12]].forEach(([i, j]) => {
        if (landmarks[i].visibility > 0.3 && landmarks[j].visibility > 0.3) {
          ctx.beginPath(); ctx.moveTo(landmarks[i].x * cw, landmarks[i].y * ch); ctx.lineTo(landmarks[j].x * cw, landmarks[j].y * ch); ctx.stroke();
        }
      });
      perf.overlayCleared = false;
    } else if (!perf.overlayCleared) {
      ctx.clearRect(0, 0, cw, ch);   // ずれた線を残さない
      perf.overlayCleared = true;
    }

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

    // 座標は幅・高さそれぞれに対する割合なので、画素の長さに戻してから角度を出す
    // （戻さないと、縦長の動画では実際より大きく、横長の動画では小さく出る）
    const dx = (wrist.x - shoulder.x) * video.videoWidth;
    const dy = (wrist.y - shoulder.y) * video.videoHeight;
    const currentTilt = Math.abs(Math.atan2(dx, dy) * 180 / Math.PI);
    stats.tilt = currentTilt;

    if (videoTime < SKIP_SEC || videoTime > video.duration - SKIP_SEC) return;
    stats.allTilts.push({ t: videoTime, tilt: currentTilt });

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

  // 結果の確かさを調べ、気になる点があれば理由を返す（結果画面で「参考値です」と添える）
  //   gap   … 解析が抜けた（端末が混み合った等）
  //   pose  … 体の位置を見つけられないコマが多い（体が画面から外れた・暗い・遠い）
  //   count … 回数がテンポと時間から見込まれる回数より少ない（圧迫の見落とし・途中で止めた）
  //   rhythm… 動きの周期をはっきり読み取れず、今までの数え方で出した（以下 3 つは finalizeAnalysis で足す）
  //   short … 動画が短く、動きの周期を調べられなかった
  //   angle … 腕の角度が圧迫中にはありえない（動画が横倒し等）
  const assessQuality = (s, medianBpm, video) => {
    const dur = video && isFinite(video.duration) ? video.duration : 0;
    const winSec = dur - SKIP_SEC * 2;
    const q = s.q;
    const detail = { winSec: +winSec.toFixed(2), samples: q.samples, detected: q.detected, firstT: q.firstT, lastT: q.prevT, maxGapAt: q.maxGapAt, filled: perfRef.current.filled };
    if (winSec <= 0) return { warnings: [], detail };
    // 区間の終わりまでの抜け
    let missing = q.missing;
    let maxGap = q.maxGap;
    const tail = (dur - SKIP_SEC) - (q.prevT ?? SKIP_SEC);
    if (tail > SAMPLE_SEC * 1.5) { missing += tail - SAMPLE_SEC; maxGap = Math.max(maxGap, tail); }
    const poseRatio = q.samples > 0 ? q.detected / q.samples : 0;
    const expected = medianBpm > 0 ? winSec * medianBpm / 60 : 0;
    Object.assign(detail, { maxGap: +maxGap.toFixed(2), missingRatio: +(missing / winSec).toFixed(3), poseRatio: +poseRatio.toFixed(3), expected: +expected.toFixed(1) });

    const warnings = [];
    if (maxGap > Q_MAX_GAP_SEC || missing / winSec > Q_MISSING_RATIO) warnings.push('gap');
    if (poseRatio < Q_POSE_RATIO) warnings.push('pose');
    if (expected > 0 && s.compressions < expected * Q_COUNT_RATIO) warnings.push('count');
    return { warnings, detail };
  };

  const finalizeAnalysis = () => {
    isAnalyzingRef.current = false;
    stopLoop();
    const video = videoRef.current;
    if (video) { video.onended = null; video.playbackRate = 1; }
    setProgress(100);
    setIsProcessing(false);
    setFinishing(false);
    setFinishInfo({ pct: 0 });
    const perf = perfRef.current;
    // 再生中の結果と、後から解析し直した所の結果を時刻順に並べて、最初から数え直す
    // （流し直したときは、流し直した結果とその後に補った所だけを使う。追跡の続いた結果どうしで数える）
    statsRef.current = newStats();
    const used = perf.replaySeg ? perf.results.filter((r) => r.seg >= perf.replaySeg) : perf.results;
    for (const r of [...used].sort((x, y) => x.t - y.t)) {
      trackSample(r.t);
      trackPose(r.t, !!r.lms);
      if (r.lms) processFrame(r.lms, r.t, false);
    }
    const s = statsRef.current;
    // 回数とテンポは、数える区間全体の上下の動きの周期から出し直す（見落としでテンポが半分に出るのを防ぐ）。
    // 繰り返しの動きがはっきりしないとき（動いていない・動きが小さい・リズムが大きく乱れる）は、上で数えた結果を使い、
    // 「参考値です」と添える（今までの数え方は、粗い映像の細かいぶれを圧迫と数えることがあるため）。
    let rhythm = null;
    let even = null;   // テンポのむら
    if (isPeriodRhythm() && video && isFinite(video.duration)) {
      rhythm = analyzeRhythm(used, SKIP_SEC, video.duration - SKIP_SEC);
      if (rhythm.ok) {
        even = checkEvenness(used, SKIP_SEC, video.duration - SKIP_SEC, rhythm);
        s.compressions = even.count;
        s.bpmValues = [even.bpm];
        // 腕の傾きは、押している間（数えた底の前後半拍ずつ）のすべてのコマの中央の値を使う。
        // 1 回につき 1 コマだけで測るより、骨格の読み取りの一瞬のずれに左右されにくい。
        // 手を止めて体を起こしている間は含めない
        const half = 30 / even.bpm;
        s.tiltValues = s.allTilts.filter((x) => even.peakTimes.some((p) => Math.abs(p - x.t) <= half)).map((x) => x.tilt);
      }
    }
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
        tooShort: !!video && video.duration < SHORT_VIDEO_SEC,
      } });
      return;
    }

    // 傾きを1度も測れなかった（中央の値は 0° になる）・ありえない角度のときは、姿勢を合格にしない
    const tiltUnknown = s.tiltValues.length === 0 || medianTilt >= TILT_IMPOSSIBLE;
    const scoreData = {
      compressions: s.compressions,
      medianBpm,
      medianTilt,
      isBpmOk: medianBpm >= 100 && medianBpm <= 120,
      isTiltOk: !tiltUnknown && medianTilt <= 20
    };
    const quality = assessQuality(s, medianBpm, video);
    if (rhythm && !rhythm.ok) quality.warnings.push(rhythm.reason === 'short' ? 'short' : 'rhythm');
    if (tiltUnknown) quality.warnings.push('angle');
    if (even?.uneven) quality.tempoUneven = even.trend || 'mixed';   // 合否は変えず、助言だけ添える
    if (typeof window !== 'undefined') window.__veLast = { scoreData, quality, rhythm: rhythm && { ok: rhythm.ok, reason: rhythm.reason, signal: rhythm.signal, count: rhythm.count, bpm: rhythm.bpm, missed: rhythm.missed, uneven: even && { on: even.uneven, diff: even.diff, trend: even.trend }, amp: rhythm.amp, periodicity: rhythm.periodicity }, engine: poseEngine, dropped: perf.dropped, cutFrom: perf.cutFrom, replayed: !!perf.replaySeg, procMs: Math.round(perf.procEma) };   // 確認用
    navigate('/result', { state: { mode: 'video_eval', scoreData, quality, bpm: medianBpm, isFinished: true } });
  };

  // ワーカーから1コマ分の結果が届いた
  const onWorkerResult = (msg) => {
    if (!isAnalyzingRef.current || msg.runId !== runIdRef.current) return;   // 古い回の結果
    const perf = perfRef.current;
    const video = videoRef.current;
    perf.pending -= 1;
    perf.lastResultAt = nowMs();
    perf.lastProgressAt = perf.lastResultAt;
    perf.received += 1;
    if (perf.captureDone) updateFinish();
    if (msg.error) {
      console.warn('MediaPipe inference error:', msg.error);
      perf.errStreak += 1;
      if (perf.errStreak >= ERROR_STREAK_MAX) { engineFailed(msg.error); return; }
    } else {
      perf.errStreak = 0;
    }

    // ワーカーの推論にかかった時間（流し直す速さを決めるのに使う）
    if (poseEngine === 'worker' && msg.ms > 0) perf.procEma = perf.procEma ? 0.8 * perf.procEma + 0.2 * msg.ms : msg.ms;
    if (msg.keep) perf.results.push({ t: msg.t, lms: msg.lms, seg: msg.seg });   // 結果は最後に時刻順に並べて数え直す
    if (msg.seg === 0) {
      // 再生中の表示（傾き・回数・骨格の線）。AI の処理は映像より少し（多くの端末で 0.5 秒ほど）遅れるが、
      // 圧迫中の体の動きは小さいので、1 秒以内の遅れなら線は体からほとんどずれない。それより遅れたら線は消す
      trackPose(msg.t, !!msg.lms);
      perf.liveResults.push({ t: msg.t, lms: msg.lms || null });
      if (msg.lms) {
        const inSync = !!video && !perf.captureDone && Math.abs(video.currentTime - msg.t) < SKELETON_MAX_LAG_SEC;
        processFrame(msg.lms, msg.t, inSync);
      } else if (!perf.overlayCleared) {
        clearOverlay();   // 体を見失ったら、前の線を残さない
      }
      if (!perf.captureDone) updateUi(msg.t);
    }

    if (perf.captureDone && perf.fillDone) {
      if (perf.pending <= 0) finalizeAnalysis();
      else armFinishTimer();
    } else if (perf.captureDone) {
      armFinishTimer();   // 仕上げ中に結果が届いている＝AI は動いている（ためたコマの解析を待つ間など）
    }
  };
  const onWorkerResultRef = useRef(null);
  useEffect(() => { onWorkerResultRef.current = onWorkerResult; });
  useEffect(() => {
    setPoseWorkerListener((msg) => onWorkerResultRef.current?.(msg));
    return () => setPoseWorkerListener(null);
  }, []);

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
                    <User2 color="var(--primary)" size={28} style={{ flexShrink: 0 }} />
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
                  <Clock color="var(--primary)" size={28} style={{ flexShrink: 0 }} />
                  <div>
                    <h4 style={{ margin: '0 0 6px', fontSize: '1rem', fontWeight: 900 }}>② 動画は20秒程度が推奨です</h4>
                    <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 'bold', color: '#555', lineHeight: 1.5 }}>
                      撮影を始めてから押し始め、押し終わってから撮影を止めてください（最初と最後の3秒は数えません）
                    </p>
                  </div>
                </div>
                <div style={{ background: '#FFF0F3', padding: '24px', borderRadius: '24px', display: 'flex', gap: '16px', border: '2px solid #FFD1DC' }}>
                  <AlertCircle color="var(--primary)" size={28} style={{ flexShrink: 0 }} />
                  <p style={{ margin: 0, fontSize: '0.85rem', fontWeight: 'bold', color: '#333', lineHeight: 1.5 }}>
                    体全体と腕の動きが画面に収まる距離で撮影してください。撮影環境によっては正しく測定できない場合があります。その場合はもう一度撮影してみてください。
                  </p>
                </div>
              </div>

              <button onClick={() => setShowInstructions(false)} className="btn-pop" style={{ width: '100%', padding: '18px', fontSize: '1.1rem' }}>
                わかりました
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
                  setIsShortVideo(isFinite(v.duration) && v.duration < SHORT_VIDEO_SEC);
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

              {/* 仕上げ中: 動画は流し終え、残りのコマを AI が解析している。待っていることがはっきり分かるように大きく出す */}
              {isProcessing && finishing && (
                <div role="status" aria-live="polite" style={{
                  position: 'absolute', inset: 0, zIndex: 20, display: 'flex', alignItems: 'center', justifyContent: 'center',
                  gap: '16px', padding: '12px 18px', color: 'white',
                  background: 'rgba(20, 24, 31, 0.72)', backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)',
                }}>
                  <div style={{ position: 'relative', width: '68px', height: '68px', flexShrink: 0 }}>
                    <svg viewBox="0 0 68 68" width="68" height="68" style={{ transform: 'rotate(-90deg)' }}>
                      <circle cx="34" cy="34" r="29" fill="none" stroke="rgba(255,255,255,0.18)" strokeWidth="7" />
                      <circle cx="34" cy="34" r="29" fill="none" stroke="var(--secondary)" strokeWidth="7" strokeLinecap="round"
                        strokeDasharray={2 * Math.PI * 29} strokeDashoffset={2 * Math.PI * 29 * (1 - finishInfo.pct / 100)}
                        style={{ transition: 'stroke-dashoffset 0.3s linear' }} />
                    </svg>
                    <div style={{ position: 'absolute', inset: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', fontWeight: 900, fontSize: '1rem', fontVariantNumeric: 'tabular-nums' }}>
                      {Math.round(finishInfo.pct)}%
                    </div>
                  </div>
                  <div style={{ textAlign: 'left', minWidth: 0 }}>
                    <div style={{ fontWeight: 900, fontSize: '1rem', marginBottom: '4px' }}>結果をまとめています</div>
                    <div style={{ fontSize: '0.78rem', fontWeight: 700, opacity: 0.85, lineHeight: 1.5 }}>
                      AIが残りの動きを確認しています
                    </div>
                    <div style={{ fontSize: '0.68rem', fontWeight: 700, opacity: 0.65, marginTop: '2px' }}>終わると自動で結果画面に移ります</div>
                  </div>
                </div>
              )}

              {isProcessing && !finishing && (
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

        {/* 時間がかかっているときの案内。勝手には読み込み直さず、待つか読み込み直すかを選んでもらう */}
        {!isModelLoaded && !modelFailed && (
          <ReloadNotice since={getAiLoadStartedAt()} afterMs={SLOW_LOAD_MS} title="AIの準備に時間がかかっています"
            text={`通信が遅い場合は、そのままお待ちください。しばらく変わらないときは、読み込み直してください。${videoSrc ? '動画は選び直しになります。' : ''}`} />
        )}
        {isModelLoaded && !isProcessing && poseEngine === 'main' && workerFailReason === WORKER_TIMEOUT && (
          <ReloadNotice title="結果が出るまで、いつもより時間がかかります"
            text={`AIの準備が間に合わず、予備の方式で動いています。このまま使えますが、読み込み直すと速くなることがあります。${videoSrc ? '動画は選び直しになります。' : ''}`} />
        )}
        {isProcessing && finishing && (
          <ReloadNotice afterMs={SLOW_FINISH_MS} title="結果をまとめるのに時間がかかっています"
            text="％の数字が増えていれば、そのままお待ちください。変わらないときは、読み込み直してください。動画は選び直しになります。" />
        )}

        {videoSrc && isShortVideo && !isProcessing && (
          <div role="note" style={{ width: '100%', maxWidth: '800px', marginTop: '16px', background: '#FFF7E6', border: '2px solid #F5B94A', borderRadius: '16px', padding: '12px 16px', display: 'flex', alignItems: 'center', gap: '10px', color: '#92400E', fontWeight: 900, fontSize: '0.85rem', lineHeight: 1.6 }}>
            <Clock size={20} style={{ flexShrink: 0 }} />
            動画が短いため、正しく測れないことがあります。20秒ほどで撮影してください。
          </div>
        )}

        <div style={{ width: '100%', maxWidth: '800px', marginTop: '20px', background: 'white', padding: '16px', borderRadius: '16px', border: '2px solid #EEE', display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '12px' }}>
          <div style={{ fontSize: '0.8rem', fontWeight: 900 }}>現在の傾き: {debugData.tilt}°</div>
          <div style={{ fontSize: '0.8rem', fontWeight: 900 }}>圧迫回数: {debugData.compressions === null ? '計測中' : `${debugData.compressions}回`}</div>
          <p style={{ gridColumn: '1 / -1', margin: 0, fontSize: '0.7rem', color: '#777', fontWeight: 700, lineHeight: 1.6 }}>
            ※解析中に表示している回数及び角度は暫定値であり、誤差を含む場合があります。解析終了後に全体を再集計し、確定した結果を結果画面に表示します。
          </p>
          {/* 解析の方式（実機での確認用）。W = ワーカーで解析 / M = 画面側で解析（ワーカーを使えない端末）。
              解析中は 1コマの推論にかかった時間（ms）も出す。M のときは、ワーカーを使えなかった理由も出す */}
          {isModelLoaded && (
            <div style={{ gridColumn: '1 / -1', fontSize: '0.65rem', color: '#BBB', fontWeight: 700, textAlign: 'right', wordBreak: 'break-all' }}>
              AI: {poseEngine === 'worker' ? 'W' : 'M'}・{poseDelegate || '-'}{debugData.ms > 0 ? `・${debugData.ms}ms` : ''}
              {poseEngine !== 'worker' && workerFailReason ? `（${String(workerFailReason).slice(0, 80)}）` : ''}
            </div>
          )}
        </div>

      </main>
    </div>
  );
};

export default VideoEvaluation;
