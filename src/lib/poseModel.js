// ビデオ評価で使う姿勢推定 AI（MediaPipe Pose Landmarker）の読み込みと共有。
// App 起動時の先読みと VideoEvaluation 画面の両方から使うため、画面とは別のモジュールにしている。
//
// 動かし方は2通り:
//   'worker' … 画面とは別の作業場所（Web Worker）で推論する。動画を通常の速さで流したまま解析できる。
//   'main'   … 画面と同じ場所で推論する（以前からの方式）。ワーカーで AI を作れない端末
//              （iOS 16 以前の Safari など）向けの予備。推論が遅い端末では再生を遅くして解析する。
// 起動時にワーカーを試し、だめなら 'main' に切り替える。
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { WASM_URL, MODEL_URL, POSE_OPTIONS } from './poseConfig.js';

export let globalPoseLandmarker = null;   // 'main' のときの AI
export let poseEngine = null;             // 'worker' | 'main' | null（未準備）
export let poseDelegate = null;           // 'GPU' | 'CPU'（AI をどちらで動かしているか）
export let aiLoadError = null;
let aiLoadPromise = null;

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
export const postToPoseWorker = (msg, transfer) => poseWorker?.postMessage(msg, transfer || []);

const initWorker = () => new Promise((resolve) => {
  let w;
  try {
    w = new Worker(new URL('./pose.worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    console.warn('AI: ワーカーを作れないため画面側で動かします', e);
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
      w.terminate();
    }
    resolve(ok);
  };
  const timer = setTimeout(() => finish(false, 'timeout'), WORKER_INIT_TIMEOUT_MS);
  w.onmessage = (e) => {
    if (e.data?.type === 'ready') { readyDelegate = e.data.delegate; finish(true); }
    else if (e.data?.type === 'error') finish(false, e.data.message);
  };
  w.onerror = (e) => { e.preventDefault?.(); finish(false, e.message || 'worker error'); };
  w.postMessage({ type: 'init' });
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

// 読み込みに成功したら true。
export const preloadAIModel = () => {
  if (poseEngine) return Promise.resolve(true);
  if (aiLoadPromise) return aiLoadPromise;

  aiLoadError = null;
  aiLoadPromise = (async () => {
    try {
      const canUseWorker = typeof Worker !== 'undefined' && typeof OffscreenCanvas !== 'undefined'
        && forcedEngine() !== 'main';
      if (canUseWorker && await initWorker()) {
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
