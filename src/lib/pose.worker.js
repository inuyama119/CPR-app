// ビデオ評価の姿勢推定 AI を、画面とは別の作業場所（Web Worker）で動かす。
// 画面側は動画を通常の速さで流しながらコマを小さく写し取って送るだけにし、
// 重い推論はここで順番に処理する。推論が遅い端末でも映像がかくついたり遅くなったりしない。
import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision';
import { WASM_URL, MODEL_URL, POSE_OPTIONS } from './poseConfig.js';

// MediaPipe は読み込み用スクリプトを importScripts で読む。開発サーバーではワーカーが
// モジュール形式になり importScripts が使えないので、そのときは self.import が呼ばれる。
// 読み込み用スクリプトは ModuleFactory をグローバルに置く普通のスクリプトなので、
// 取ってきてグローバルの場所で実行する（本番の作りでは importScripts がそのまま使われる）。
if (typeof self.import !== 'function') {
  self.import = async (url) => {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`読み込み失敗 ${res.status}`);
    (0, eval)(await res.text());
  };
}

let landmarker = null;
let delegate = null;
let lastTs = 0;          // VIDEO モードはタイムスタンプが単調増加でないとエラーになる
let curKey = '';        // 回（runId）と区切り（seg）。変わったらタイムスタンプの基準を取り直す
let runBase = 0;
let queue = [];          // 届いたコマ（古い回のコマは捨てられるよう、自前の順番待ちにする）
let pumping = false;
let slowMs = 0;          // 確認用: 1コマごとにわざと遅らせる時間（遅い端末をまねる。通常は 0）

const create = async (vision, d) => PoseLandmarker.createFromOptions(vision, {
  ...POSE_OPTIONS,
  baseOptions: { modelAssetPath: MODEL_URL, delegate: d },
  canvas: new OffscreenCanvas(1, 1),
});

const init = async () => {
  if (landmarker) return;
  if (typeof OffscreenCanvas === 'undefined') throw new Error('OffscreenCanvas 未対応');
  const vision = await FilesetResolver.forVisionTasks(WASM_URL);
  try {
    landmarker = await create(vision, 'GPU');
    delegate = 'GPU';
  } catch (gpuErr) {
    console.warn('AI(worker): GPU で作成できなかったため CPU で作成します', gpuErr);
    landmarker = await create(vision, 'CPU');
    delegate = 'CPU';
  }
  // 初回推論の準備（シェーダの準備やメモリ確保）を先に済ませる
  const dummy = new OffscreenCanvas(256, 256);
  const ctx = dummy.getContext('2d');
  ctx.fillStyle = '#888';
  ctx.fillRect(0, 0, 256, 256);
  for (let i = 0; i < 3; i++) {
    lastTs += 33;
    landmarker.detectForVideo(dummy, lastTs);
  }
};

// 骨格のうち、評価に使う肩・肘・手首（11〜16）だけを返す（受け渡しを軽くする）
const pick = (lms) => {
  const out = new Array(17).fill(null);
  for (let i = 11; i <= 16; i++) out[i] = { x: lms[i].x, y: lms[i].y, visibility: lms[i].visibility };
  return out;
};

const pump = () => {
  const job = queue.shift();
  if (!job) { pumping = false; return; }
  const { runId, seg = 0, keep = true, t, bitmap } = job;
  let lms = null;
  let error = null;
  const t0 = performance.now();
  try {
    // 回が変わったときや、抜けた所を後から解析し直すとき（動画の時刻が戻る）は、
    // タイムスタンプを1秒先に進めて基準を取り直す（逆戻りさせない・前のコマと混ぜない）
    const key = `${runId}:${seg}`;
    if (key !== curKey) {
      curKey = key;
      runBase = lastTs + 1000 - t * 1000;
    }
    const ts = Math.max(runBase + t * 1000, lastTs + 1);
    lastTs = ts;
    const r = landmarker.detectForVideo(bitmap, ts);
    if (r.landmarks && r.landmarks.length > 0) lms = pick(r.landmarks[0]);
    if (slowMs > 0) { const until = performance.now() + slowMs; while (performance.now() < until) { /* 待つ */ } }
  } catch (e) {
    error = String(e?.message || e);
  } finally {
    bitmap.close();
  }
  self.postMessage({ type: 'result', runId, seg, keep, t, lms, error, ms: performance.now() - t0, queued: queue.length });
  // 1コマごとに手を離し、その間に届いた「中止」などの知らせを先に受け取れるようにする
  setTimeout(pump, 0);
};

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type === 'init') {
    slowMs = Math.max(0, Math.min(1000, Number(msg.slowMs) || 0));
    try {
      await init();
      self.postMessage({ type: 'ready', delegate });
    } catch (err) {
      landmarker = null;
      self.postMessage({ type: 'error', message: String(err?.message || err) });
    }
  } else if (msg.type === 'frame') {
    if (!landmarker) { msg.bitmap.close(); return; }
    queue.push(msg);
    if (!pumping) { pumping = true; setTimeout(pump, 0); }
  } else if (msg.type === 'cancel') {
    // 中止した回のまだ処理していないコマは捨てる
    queue = queue.filter((j) => {
      if (j.runId === msg.runId) { j.bitmap.close(); return false; }
      return true;
    });
  }
};
