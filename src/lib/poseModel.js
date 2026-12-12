// ビデオ評価で使う姿勢推定 AI（MediaPipe Pose Landmarker）の読み込みと共有。
// App 起動時の先読みと VideoEvaluation 画面の両方から使うため、画面とは別のモジュールにしている。
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';

export let globalPoseLandmarker = null;
export let aiLoadError = null;
let aiLoadPromise = null;

const WASM_URL  = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.34/wasm';
const MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_full/float16/1/pose_landmarker_full.task';

export const nowMs = () => performance.now();

// MediaPipe の VIDEO モードは、呼び出しごとのタイムスタンプが単調増加でないとエラーになる。
// 動画を選び直して 0 秒から解析し直しても逆戻りしないよう、ここで一元管理する。
let lastDetectTs = 0;
export const nextDetectTs = (candidateMs) => {
  const ts = Math.max(candidateMs, lastDetectTs + 1);
  lastDetectTs = ts;
  return ts;
};
export const getLastDetectTs = () => lastDetectTs;

// 読み込みに成功したら true。GPU で作れなければ CPU で作り直す（WebGL2 が使えない端末向け）。
export const preloadAIModel = () => {
  if (globalPoseLandmarker) return Promise.resolve(true);
  if (aiLoadPromise) return aiLoadPromise;

  aiLoadError = null;
  aiLoadPromise = (async () => {
    try {
      const vision = await FilesetResolver.forVisionTasks(WASM_URL);
      const options = (delegate) => ({
        baseOptions: { modelAssetPath: MODEL_URL, delegate },
        runningMode: 'VIDEO',
        numPoses: 1, minPoseDetectionConfidence: 0.5, minPosePresenceConfidence: 0.5, minTrackingConfidence: 0.5,
      });
      try {
        globalPoseLandmarker = await PoseLandmarker.createFromOptions(vision, options('GPU'));
      } catch (gpuErr) {
        console.warn('AI: GPU で作成できなかったため CPU で作成します', gpuErr);
        globalPoseLandmarker = await PoseLandmarker.createFromOptions(vision, options('CPU'));
      }

      // GPU パイプラインを事前ウォームアップ（初回 detectForVideo のラグを解消）
      // ダミーキャンバスで数フレーム推論し、シェーダコンパイル・メモリ確保を済ませる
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
      return true;
    } catch (e) {
      console.error('AI Preload Error', e);
      aiLoadError = e;
      return false;
    } finally {
      aiLoadPromise = null;   // 成功時は globalPoseLandmarker で判定、失敗時は再呼び出しでリトライできる
    }
  })();
  return aiLoadPromise;
};
