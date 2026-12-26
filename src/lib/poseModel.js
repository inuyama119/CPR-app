// ビデオ評価で使う姿勢推定 AI（MediaPipe Pose Landmarker）の読み込みと共有。
// App 起動時の先読みと VideoEvaluation 画面の両方から使うため、画面とは別のモジュールにしている。
//
// 動かし方は2通り:
//   'worker' … 画面とは別の作業場所（Web Worker）で推論する。動画を通常の速さで流したまま解析できる。
//   'main'   … 画面と同じ場所で推論する。ワーカーで AI を作れない端末向けの予備。
//              こちらも動画は通常の速さで流す（再生中は表示用に休みながら推論し、再生後に流し直して全部のコマを解析する）。
//              画面側からは、ワーカーと同じ受け渡し（postToPoseWorker → 結果の受け取り）で使える。
// 起動時にワーカーを試し、だめなら 'main' に切り替える。
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { WASM_URL, MODEL_URL, POSE_OPTIONS } from './poseConfig.js';

export let globalPoseLandmarker = null;   // 'main' のときの AI
export let poseEngine = null;             // 'worker' | 'main' | null（未準備）
export let poseDelegate = null;           // 'GPU' | 'CPU'（AI をどちらで動かしているか）
export let aiLoadError = null;
export let workerFailReason = null;       // ワーカー方式を使えなかった理由（実機での確認用に画面に出す）
let aiLoadPromise = null;
let aiLoadStartedAt = 0;                  // 読み込みを始めた時刻（時間がかかっているかを見る）
export const getAiLoadStartedAt = () => aiLoadStartedAt;
export const WORKER_TIMEOUT = 'timeout';  // 準備が間に合わず予備の方式に切り替えた（読み込み直すと直ることがある）

export const nowMs = () => performance.now();

// 解析の回ごとの番号。画面を離れて戻ると画面側の記録は作り直されるが、ワーカーは同じものを
// 使い続けるので、番号はアプリ全体で重ならないようにする（前の回の結果が混ざらないように）
let runSeq = 0;
export const nextRunId = () => ++runSeq;
export const isAIReady = () => poseEngine !== null;

// ── 'main' 用: タイムスタンプの一元管理 ──────────────────────────────────────
// MediaPipe の VIDEO モードは、呼び出しごとのタイムスタンプが単調増加でないとエラーになる。
// 動画を選び直して 0 秒から解析し直しても逆戻りしないよう、ここで一元管理する。
let lastDetectTs = 0;
export const nextDetectTs = (candidateMs) => {
  const ts = Math.max(candidateMs, lastDetectTs + 1);
  lastDetectTs = ts;
  return ts;
};
export const getLastDetectTs = () => lastDetectTs;

// ── 'worker' 用 ─────────────────────────────────────────────────────────────
let poseWorker = null;
let workerListener = null;
const WORKER_INIT_TIMEOUT_MS = 90000;   // 回線が遅いとモデル（約9MB）の取得に時間がかかる

// 解析結果の受け取り先を登録する（ビデオ評価画面が1つだけ登録する）
export const setPoseWorkerListener = (fn) => { workerListener = fn; };
// 'worker' のときはワーカーへ送る。'main' のときはこの場で推論し、ワーカーと同じ形の結果をすぐ返す
export const postToPoseWorker = (msg, transfer) => {
  if (poseEngine === 'main') { runOnMain(msg); return; }
  poseWorker?.postMessage(msg, transfer || []);
};

// 'main' 用: 1コマ推論して結果を返す（pose.worker.js の pump と同じ約束事）。
// msg.source は動画そのもの（写し取らずに、今表示しているコマをそのまま渡す）
let mainKey = '';
let mainBase = 0;
const runOnMain = (msg) => {
  if (msg.type !== 'frame') return;   // 'cancel': こちらには処理待ちのコマが無い
  const { runId, seg = 0, keep = true, t, source } = msg;
  let lms = null;
  let error = null;
  const t0 = nowMs();
  try {
    // 回や区切りが変わったら、タイムスタンプを1秒先に進めて基準を取り直す（逆戻りさせない）
    const key = `${runId}:${seg}`;
    if (key !== mainKey) {
      mainKey = key;
      mainBase = lastDetectTs + 1000 - t * 1000;
    }
    const r = globalPoseLandmarker.detectForVideo(source, nextDetectTs(mainBase + t * 1000));
    if (r.landmarks && r.landmarks.length > 0) {
      // 評価に使う肩・肘・手首（11〜16）だけを写し取る（ワーカーと同じ形。AI 側の値の使い回しの影響を受けない）
      const src = r.landmarks[0];
      lms = new Array(17).fill(null);
      for (let i = 11; i <= 16; i++) lms[i] = { x: src[i].x, y: src[i].y, visibility: src[i].visibility };
    }
  } catch (e) {
    error = String(e?.message || e);
  }
  workerListener?.({ type: 'result', runId, seg, keep, t, lms, error, ms: nowMs() - t0, queued: 0 });
};

const initWorker = () => new Promise((resolve) => {
  let w;
  try {
    w = new Worker(new URL('./pose.worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    console.warn('AI: ワーカーを作れないため画面側で動かします', e);
    workerFailReason = `ワーカー作成不可: ${e?.message || e}`;
    resolve(false);
    return;
  }
  let settled = false;
  let readyDelegate = null;
  const finish = (ok, err) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (ok) {
      poseWorker = w;
      poseDelegate = readyDelegate;
      w.onmessage = (e) => { if (e.data?.type === 'result') workerListener?.(e.data); };
      w.onerror = (e) => console.warn('AI(worker) error', e.message);
    } else {
      console.warn('AI: ワーカーで AI を作れなかったため画面側で動かします', err);
      workerFailReason = String(err || '不明');
      w.terminate();
    }
    resolve(ok);
  };
  const timer = setTimeout(() => finish(false, WORKER_TIMEOUT), WORKER_INIT_TIMEOUT_MS);
  w.onmessage = (e) => {
    if (e.data?.type === 'ready') { readyDelegate = e.data.delegate; finish(true); }
    else if (e.data?.type === 'error') finish(false, e.data.message);
  };
  w.onerror = (e) => { e.preventDefault?.(); finish(false, e.message || 'worker error'); };
  w.postMessage({ type: 'init', slowMs: debugSlowMs() });
});

// ── 'main' 用: 画面側で AI を作る ────────────────────────────────────────────
// GPU で作れなければ CPU で作り直す（WebGL2 が使えない端末向け）。
const initMain = async () => {
  const vision = await FilesetResolver.forVisionTasks(WASM_URL);
  const options = (delegate) => ({ ...POSE_OPTIONS, baseOptions: { modelAssetPath: MODEL_URL, delegate } });
  try {
    globalPoseLandmarker = await PoseLandmarker.createFromOptions(vision, options('GPU'));
    poseDelegate = 'GPU';
  } catch (gpuErr) {
    console.warn('AI: GPU で作成できなかったため CPU で作成します', gpuErr);
    globalPoseLandmarker = await PoseLandmarker.createFromOptions(vision, options('CPU'));
    poseDelegate = 'CPU';
  }
  // GPU パイプラインを事前ウォームアップ（初回 detectForVideo のラグを解消）
  try {
    const dummy = document.createElement('canvas');
    dummy.width = 256;
    dummy.height = 256;
    const dctx = dummy.getContext('2d');
    dctx.fillStyle = '#888';
    dctx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 3; i++) {
      globalPoseLandmarker.detectForVideo(dummy, nextDetectTs(nowMs()));
    }
  } catch (warmErr) {
    console.warn('AI Warmup skipped:', warmErr);
  }
};

// 確認用: URL に ?engine=main を付けると、ワーカーを使わない方式で動かす
const forcedEngine = () => {
  try { return new URLSearchParams(window.location.search).get('engine'); } catch { return null; }
};

// 確認用: URL に ?slowms=100 を付けると、ワーカーの推論を 1コマごとに 100ms 遅らせる（遅い端末をまねる）
const debugSlowMs = () => {
  try { return Number(new URLSearchParams(window.location.search).get('slowms')) || 0; } catch { return 0; }
};

// 読み込みに成功したら true。
export const preloadAIModel = () => {
  if (poseEngine) return Promise.resolve(true);
  if (aiLoadPromise) return aiLoadPromise;

  aiLoadError = null;
  aiLoadStartedAt = nowMs();
  aiLoadPromise = (async () => {
    try {
      workerFailReason = typeof Worker === 'undefined' ? 'Worker 未対応'
        : typeof OffscreenCanvas === 'undefined' ? 'OffscreenCanvas 未対応'
        : forcedEngine() === 'main' ? 'engine=main 指定' : null;
      if (!workerFailReason && await initWorker()) {
        poseEngine = 'worker';
      } else {
        await initMain();
        poseEngine = 'main';
      }
      if (typeof window !== 'undefined') window.__poseEngine = poseEngine;   // 確認用
      return true;
    } catch (e) {
      console.error('AI Preload Error', e);
      aiLoadError = e;
      return false;
    } finally {
      aiLoadPromise = null;   // 失敗時は再呼び出しでリトライできる
    }
  })();
  return aiLoadPromise;
};

// AI が止まった（ワーカーが応答しない・推論が続けて失敗する）ときに作り直す。
// iPhone はアプリを裏に回すと GPU の描画環境を手放すことがあり、そのあと推論が失敗し続けることがある。
export const restartPoseEngine = () => {
  try { poseWorker?.terminate(); } catch { /* 止まっていても続行 */ }
  poseWorker = null;
  try { globalPoseLandmarker?.close(); } catch { /* 同上 */ }
  globalPoseLandmarker = null;
  poseEngine = null;
  poseDelegate = null;
  return preloadAIModel();
};
