/**
 * 動画解析の回数・テンポを、骨格の動き全体の「繰り返しの周期」から求める（画面に触らない計算だけ）。
 *
 * 1コマずつの上下の向きの変わり目を数える方法は、動きが小さい・映りが悪いと押し込みを見落とし、
 * 間隔が倍になってテンポが半分（100 → 50回/分）に出ることがある。
 * ここでは数える区間全体の上下の動きから周期を求めるので、何回か見落としてもテンポがずれにくい。
 *
 *  1. 手首と肩の上下の平均を、腕の長さで割る（撮る距離による動きの大きさの差をならす）
 *  2. 1秒あたり 15 点の等間隔に並べ直す（抜けは前後から直線でつなぐ）
 *  3. 1秒の移動平均を引いてゆっくりした揺れを除き、3点の平均で細かいぶれを除く
 *  4. 自己相関（ずらして重ねたときの似かた）が強いずらし幅＝1回の周期 → テンポ
 *  5. 周期の 6 割より近い山はまとめて、押し込みの底の山を数える → 回数
 *
 * 手首と肩の平均で繰り返しがはっきりしないとき（手首の読み取りが乱れる等）は、肩だけ、手首だけでも試す。
 *
 * 繰り返しの動きがはっきりしないとき（動いていない・動きが小さい・リズムが乱れている）は ok=false を返す。
 * そのときは呼び出し側で今までの数え方の結果を使い、「参考値です」と添える。
 * 探す範囲より速い動きは、見つけた周期の半分を本当の周期とみなして数える（テンポを半分に取り違えない）。
 * 動きの大きさの基準は、繰り返しがとても規則正しいときだけ緩める（小さく押している人を数えるため）。
 * 静止している人の細かいぶれ・うなずき程度の動きは、規則正しさが低い／動きが小さすぎるので数えない。
 */
export const RHYTHM_FS = 15;               // 並べ直す間隔（1秒あたりの点の数）
const BPM_MIN = 70, BPM_MAX = 180;         // 探すテンポの範囲
const MIN_WINDOW_SEC = 4;                  // 数える区間がこれより短いと判断しない
const MIN_COVERAGE = 0.7;                  // 区間のうち骨格を見つけられたコマの割合がこれ未満なら判断しない
export const AMP_MIN = 0.02;               // 動きの大きさ（腕の長さに対する上下の揺れの標準偏差）の下限
export const PERIODICITY_MIN = 0.4;        // 周期の強さ（そのずらし幅での自己相関 ÷ ずらさないとき）の下限
export const AMP_MIN_REGULAR = 0.014;      // 繰り返しがとても規則正しいとき（PERIODICITY_REGULAR 以上）は、動きがここまで小さくても数える
const EVEN_WINDOW_SEC = 5, EVEN_STEP_SEC = 1;  // テンポのむら: 5 秒ずつ、1 秒ごとにずらして速さを出す
const EVEN_PERIODICITY_MIN = 0.5;          // その 5 秒の繰り返しがこれより弱ければ、むらの判断に使わない
export const EVEN_DIFF_BPM = 18;           // いちばん速い所と遅い所の差がこれ以上なら「むらがある」（手元の20本で普通に押した動画には出ない値）
export const PERIODICITY_REGULAR = 0.7;    // （うなずき程度の動きは約 0.008〜0.011 なので数えない）

const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * @param {{t:number, lms:Array<{x:number,y:number,visibility:number}>|null}[]} samples 時刻順でなくてもよい
 * @param {number} t0 数える区間の始まり（秒）
 * @param {number} t1 数える区間の終わり（秒）
 * @returns {{ok:boolean, reason?:string, bpm?:number, count?:number, peakTimes?:number[], amp?:number, periodicity?:number}}
 */
export function analyzeRhythm(samples, t0, t1) {
  // 使う動き: 手首と肩の平均 → 肩だけ → 手首だけ の順に試し、最初に数えられたものを使う。
  // 数えられなかったときは、最初（手首と肩の平均）の結果と理由を返す
  let first = null;
  for (const mode of ['ws', 's', 'w']) {
    const r = analyzeOne(samples, t0, t1, mode);
    if (r.ok) return { ...r, signal: mode };
    if (!first) first = r;
    if (['short', 'coverage', 'arm', 'too-fast'].includes(r.reason)) break;   // 速すぎる動きは別の動きで試すとテンポを半分に取り違えるので打ち切る
  }
  return first;
}

// mode: 'ws' 手首と肩の平均 / 's' 肩だけ / 'w' 手首だけ
function analyzeOne(samples, t0, t1, mode) {
  if (!(t1 - t0 >= MIN_WINDOW_SEC)) return { ok: false, reason: 'short' };
  const inWin = samples.filter((r) => r.t >= t0 && r.t <= t1);
  const seen = inWin.filter((r) => r.lms);
  if (!inWin.length || seen.length / inWin.length < MIN_COVERAGE) return { ok: false, reason: 'coverage' };
  // つなぐために、区間の少し外のコマも使う
  const rows = samples.filter((r) => r.lms && r.t >= t0 - 0.5 && r.t <= t1 + 0.5).sort((a, b) => a.t - b.t);
  if (rows.length < 20) return { ok: false, reason: 'coverage' };

  // よく見えている側の腕を使う（左右が入れ替わると上下の値が跳ぶので、区間を通して同じ側にする）
  const left = median(rows.map((r) => r.lms[15].visibility)) >= median(rows.map((r) => r.lms[16].visibility));
  const si = left ? 11 : 12, wi = left ? 15 : 16;
  const arm = median(rows.map((r) => Math.hypot(r.lms[wi].x - r.lms[si].x, r.lms[wi].y - r.lms[si].y)));
  if (!(arm > 0.01)) return { ok: false, reason: 'arm' };
  const pick = mode === 's' ? (r) => r.lms[si].y : mode === 'w' ? (r) => r.lms[wi].y : (r) => (r.lms[wi].y + r.lms[si].y) / 2;
  const pts = rows.map((r) => ({ t: r.t, y: pick(r) / arm }));

  const n = Math.floor((t1 - t0) * RHYTHM_FS) + 1;
  const y = new Float64Array(n);
  let j = 0;
  for (let i = 0; i < n; i++) {
    const t = t0 + i / RHYTHM_FS;
    while (j < pts.length - 2 && pts[j + 1].t < t) j++;
    const a = pts[j], b = pts[Math.min(j + 1, pts.length - 1)];
    y[i] = b.t === a.t ? a.y : a.y + (b.y - a.y) * Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t)));
  }
  const k = RHYTHM_FS >> 1;
  const hp = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0, c = 0;
    for (let m = Math.max(0, i - k); m <= Math.min(n - 1, i + k); m++) { s += y[m]; c++; }
    hp[i] = y[i] - s / c;
  }
  const sig = new Float64Array(n);
  for (let i = 0; i < n; i++) sig[i] = (hp[Math.max(0, i - 1)] + hp[i] + hp[Math.min(n - 1, i + 1)]) / 3;

  const mean = sig.reduce((a, b) => a + b, 0) / n;
  const z = sig.map((v) => v - mean);
  const ac = (lag) => { let s = 0; for (let i = 0; i + lag < n; i++) s += z[i] * z[i + lag]; return s / (n - lag); };
  const ac0 = ac(0);
  const amp = Math.sqrt(ac0);
  const lo = Math.floor(RHYTHM_FS * 60 / BPM_MAX), hi = Math.min(n - 2, Math.ceil(RHYTHM_FS * 60 / BPM_MIN));
  if (hi <= lo + 2 || !(ac0 > 0)) return { ok: false, reason: 'flat', amp };
  const vals = [];
  for (let L = lo; L <= hi; L++) vals.push([L, ac(L)]);
  const max = Math.max(...vals.map((v) => v[1]));
  // 一番強い周期の 8 割以上ある山のうち、いちばん短いもの（倍の周期を選んでテンポが半分になるのを防ぐ）
  let best = -1;
  for (let i = 1; i < vals.length - 1; i++) {
    const v = vals[i][1];
    if (v >= vals[i - 1][1] && v >= vals[i + 1][1] && v >= 0.8 * max) { best = i; break; }
  }
  if (best < 0) return { ok: false, reason: 'no-peak', amp, periodicity: max / ac0 };
  const periodicity = vals[best][1] / ac0;
  // 選んだ周期の半分でもよく重なるなら、本当の周期はもっと短い（探す範囲より速い）。
  // そのまま使うとテンポを半分に取り違えるので判断しない。正しい周期なら半分のずれでは逆向きに重なり負になる
  const half = Math.round(vals[best][0] / 2);
  const fast = half >= 2 && ac(half) > 0.5 * vals[best][1];
  // 動きが小さい・規則正しくないときは、細かいぶれを速い圧迫と取り違えないよう判断しない
  if (fast && (amp < AMP_MIN || periodicity < PERIODICITY_REGULAR)) return { ok: false, reason: 'too-fast', amp, periodicity };
  let L = vals[best][0];
  const [a, b, c] = [vals[best - 1][1], vals[best][1], vals[best + 1][1]];
  const d = a - 2 * b + c;
  if (d !== 0) L += 0.5 * (a - c) / d;   // 放物線で山の位置を細かく
  if (fast) L /= 2;
  const bpm = 60 * RHYTHM_FS / L;

  const regular = periodicity >= PERIODICITY_REGULAR;
  if (amp < (regular ? AMP_MIN_REGULAR : AMP_MIN)) return { ok: false, reason: 'small', bpm, amp, periodicity };
  if (periodicity < PERIODICITY_MIN) return { ok: false, reason: 'irregular', bpm, amp, periodicity };

  const period = L / RHYTHM_FS;
  const { count, missed, peakTimes, beats, span } = countPeaks(z, amp, t0, () => period);
  const tempo = beats >= 3 && span > 0 ? 60 * beats / span : bpm;
  return { ok: true, bpm: tempo, acBpm: bpm, count, missed, peakTimes, amp, periodicity, wave: z };
}

// 押し込みの底＝画面の下（z が大きい）の山を数える。periodAt(時刻) はその時刻あたりの 1 回の周期（秒）
function countPeaks(z, amp, t0, periodAt) {
  const n = z.length;
  const at = (i) => periodAt(t0 + i / RHYTHM_FS);
  // 周期の 6 割より近い山は 1 つにまとめ、高さは動きの大きさに合わせる
  const peaks = [];
  for (let i = 1; i < n - 1; i++) {
    if (z[i] > z[i - 1] && z[i] >= z[i + 1] && z[i] > 0.3 * amp) {
      const last = peaks.length ? peaks[peaks.length - 1] : -Infinity;
      if (i - last < Math.max(2, Math.floor(at(i) * RHYTHM_FS * 0.6))) { if (z[i] > z[last]) peaks[peaks.length - 1] = i; }
      else peaks.push(i);
    }
  }
  // 山の時刻を放物線で細かくする（1/15 秒刻みのままだとテンポが粗くなる）
  const peakTimes = peaks.map((i) => {
    const dd = z[i - 1] - 2 * z[i] + z[i + 1];
    const off = dd !== 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (z[i - 1] - z[i + 1]) / dd)) : 0;
    return t0 + (i + off) / RHYTHM_FS;
  });
  // テンポは山と山の間隔の平均から出す（リズムが揺れても平均の速さが出る）。
  // 周期の 1.5〜2.5 倍の間隔は山を 1 つ見落としたとみなして 2 回分に、それより長い間隔は中断とみなして除く。
  let beats = 0, span = 0, missed = 0;
  for (let i = 1; i < peakTimes.length; i++) {
    const iv = peakTimes[i] - peakTimes[i - 1];
    const r = iv / periodAt((peakTimes[i] + peakTimes[i - 1]) / 2);
    if (r < 1.5) { beats += 1; span += iv; }
    else if (r < 2.5) { beats += 2; span += iv; missed += 1; }
  }
  return { count: peaks.length + missed, missed, peakTimes, beats, span };
}

/**
 * テンポのむらを調べる（analyzeRhythm で数えられたときに、最後に 1 回だけ使う）。
 * 数える区間を 5 秒ずつ、1 秒ごとにずらして速さを出し、いちばん速い所と遅い所の差を見る。
 * 差が大きいときは、所ごとの周期で数え直す（全体で 1 つの周期を使うと、速い所の山をまとめてしまうため）。
 * @returns {{uneven:boolean, diff:number, trend:'faster'|'slower'|null, bpm:number, count:number, peakTimes:number[]}}
 */
export function checkEvenness(samples, t0, t1, rhythm) {
  const same = { uneven: false, diff: 0, trend: null, bpm: rhythm.bpm, count: rhythm.count, peakTimes: rhythm.peakTimes };
  const parts = [];
  for (let a = t0; a + EVEN_WINDOW_SEC <= t1 + 1e-6; a += EVEN_STEP_SEC) {
    const r = analyzeOne(samples, a, a + EVEN_WINDOW_SEC, rhythm.signal);
    if (r.ok && r.periodicity >= EVEN_PERIODICITY_MIN) parts.push({ t: a + EVEN_WINDOW_SEC / 2, bpm: r.bpm });
  }
  if (parts.length < 3) return same;
  // 1 か所だけの読み違いに引きずられないよう、前後 3 か所の中央の値でならす
  const smooth = parts.map((p, i) => ({ t: p.t, bpm: median(parts.slice(Math.max(0, i - 1), i + 2).map((q) => q.bpm)) }));
  const bpms = smooth.map((p) => p.bpm);
  const diff = Math.max(...bpms) - Math.min(...bpms);
  if (diff < EVEN_DIFF_BPM) return { ...same, diff };
  const change = bpms[bpms.length - 1] - bpms[0];
  const trend = Math.abs(change) < diff * 0.6 ? null : change > 0 ? 'faster' : 'slower';
  const near = (t) => smooth.reduce((x, y) => (Math.abs(y.t - t) < Math.abs(x.t - t) ? y : x));
  const c = countPeaks(rhythm.wave, rhythm.amp, t0, (t) => 60 / near(t).bpm);
  return { uneven: true, diff, trend, bpm: c.beats >= 3 && c.span > 0 ? 60 * c.beats / c.span : rhythm.bpm, count: c.count, peakTimes: c.peakTimes };
}
