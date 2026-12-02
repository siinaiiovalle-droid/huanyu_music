'use strict';
/**
 * 母带处理与音质评分 —— 自动流水线里"音效要好"这一条要求的落地实现。
 *
 * 处理链（自研 DSP，零第三方依赖）：
 *   1) 频段平衡：低 / 中 / 高三段能量靠向目标曲线，低不过闷、高不刺耳；
 *   2) 立体声宽度：M/S 处理，避免过窄（单声道感）或过宽（相位发虚）；
 *   3) 总线饱和 + 峰值限制：抬高密度的同时保证 MP3 编码后不削波；
 *   4) 响度归一：各首之间听感音量一致。
 *
 * 评分见 score()，daily.js 用 --min-score 作为发布门槛。
 */
const wav = require('./wav');

const SR_DEFAULT = 44100;

/* ---------------- 基础工具 ---------------- */

function rms(arr) {
  let s = 0;
  for (let i = 0; i < arr.length; i++) s += arr[i] * arr[i];
  return Math.sqrt(s / Math.max(1, arr.length));
}
const toDb = (x) => 20 * Math.log10(Math.max(1e-9, x));
const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);

/** RBJ 双二阶滤波器系数 */
function biquad(type, sr, freq, q, gainDb) {
  const A = Math.pow(10, gainDb / 40);
  const w0 = (2 * Math.PI * freq) / sr;
  const cos = Math.cos(w0);
  const sin = Math.sin(w0);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'lowpass' || type === 'highpass') {
    const alpha = sin / (2 * q);
    if (type === 'lowpass') { b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = (1 - cos) / 2; }
    else { b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = (1 + cos) / 2; }
    a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
  } else if (type === 'peaking') {
    const alpha = sin / (2 * q);
    b0 = 1 + alpha * A; b1 = -2 * cos; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cos; a2 = 1 - alpha / A;
  } else {
    const alpha = (sin / 2) * Math.sqrt(2 * (A + 1 / A));
    if (type === 'lowshelf') {
      b0 = A * ((A + 1) - (A - 1) * cos + 2 * Math.sqrt(A) * alpha);
      b1 = 2 * A * ((A - 1) - (A + 1) * cos);
      b2 = A * ((A + 1) - (A - 1) * cos - 2 * Math.sqrt(A) * alpha);
      a0 = (A + 1) + (A - 1) * cos + 2 * Math.sqrt(A) * alpha;
      a1 = -2 * ((A - 1) + (A + 1) * cos);
      a2 = (A + 1) + (A - 1) * cos - 2 * Math.sqrt(A) * alpha;
    } else { // highshelf
      b0 = A * ((A + 1) + (A - 1) * cos + 2 * Math.sqrt(A) * alpha);
      b1 = -2 * A * ((A - 1) + (A + 1) * cos);
      b2 = A * ((A + 1) + (A - 1) * cos - 2 * Math.sqrt(A) * alpha);
      a0 = (A + 1) - (A - 1) * cos + 2 * Math.sqrt(A) * alpha;
      a1 = 2 * ((A - 1) - (A + 1) * cos);
      a2 = (A + 1) - (A - 1) * cos - 2 * Math.sqrt(A) * alpha;
    }
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

function applyBiquad(arr, c) {
  const [b0, b1, b2, a1, a2] = c;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < arr.length; i++) {
    const x = arr[i];
    const y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
    x2 = x1; x1 = x; y2 = y1; y1 = y;
    arr[i] = y;
  }
}

function lowpass(arr, sr, cut) { applyBiquad(arr, biquad('lowpass', sr, cut, 0.707, 0)); }
function highpass(arr, sr, cut) { applyBiquad(arr, biquad('highpass', sr, cut, 0.707, 0)); }

/**
 * 低频清理：合成链会累积直流与次声（听不见却吃动态、让低频发浑），
 * 先减掉直流，再用两级 40Hz 高通滤除次声；40Hz 以下本就没有乐音，滤掉反而更干净。
 */
function dcBlock(arr, sr, cut = 40) {
  let mean = 0;
  for (let i = 0; i < arr.length; i++) mean += arr[i];
  mean /= Math.max(1, arr.length);
  if (Math.abs(mean) > 1e-6) for (let i = 0; i < arr.length; i++) arr[i] -= mean;
  highpass(arr, sr, cut);
  highpass(arr, sr, cut);
}

/* ---------------- 分析 ---------------- */

/** 频段能量：低 <200Hz、中 200Hz–4kHz、高 >4kHz */
function bandBalance(mono, sr) {
  const low = Float32Array.from(mono);
  const high = Float32Array.from(mono);
  lowpass(low, sr, 200);
  highpass(high, sr, 4000);
  const mid = Float32Array.from(mono);
  lowpass(mid, sr, 4000);
  highpass(mid, sr, 200);
  const l = rms(low), m = rms(mid), h = rms(high);
  const total = l + m + h || 1;
  return { low: l / total, mid: m / total, high: h / total };
}

/** 立体声相关度：接近 1 说明几乎没有宽度，过小说明相位发虚 */
function correlation(L, R) {
  let sll = 0, srr = 0, slr = 0;
  const step = Math.max(1, Math.floor(L.length / 400000));
  let n = 0;
  for (let i = 0; i < L.length; i += step) { sll += L[i] * L[i]; srr += R[i] * R[i]; slr += L[i] * R[i]; n++; }
  if (!n || sll <= 0 || srr <= 0) return 1;
  return clamp(slr / Math.sqrt(sll * srr), -1, 1);
}

function analyse(file) {
  const w = wav.readWav(file);
  const sr = w.sampleRate;
  const L = w.channels[0];
  const R = w.numChannels > 1 ? w.channels[1] : w.channels[0];
  const mono = w.numChannels === 1 ? L : wav.toMono(w);
  const dur = mono.length / sr;

  let peak = 0, clipped = 0;
  for (let i = 0; i < mono.length; i++) {
    const a = Math.abs(mono[i]);
    if (a > peak) peak = a;
    if (a >= 0.999) clipped++;
  }
  const seg = 16;
  const segLen = Math.floor(mono.length / seg);
  const bars = [];
  let silent = 0;
  for (let s = 0; s < seg; s++) {
    bars.push(rms(mono.subarray(s * segLen, (s + 1) * segLen)));
    if (bars[s] < 0.001) silent++;
  }
  const r = rms(mono);
  return {
    file, durationSec: Math.round(dur * 100) / 100, sampleRate: sr, channels: w.numChannels,
    rms: r, dbfs: toDb(r), peak, crestDb: toDb(peak / Math.max(1e-9, r)),
    bands: bandBalance(mono, sr), corr: correlation(L, R),
    clippedSamples: clipped, silentSegments: silent,
    bars: bars.map((v) => Math.round(v * 1000) / 1000)
  };
}

/* ---------------- 评分 ---------------- */

// 目标取值贴合本引擎的音色特点（合成音色高频天生偏少），高频目标过高只会逼出刺耳的噪声
const TARGET = { rms: 0.16, low: 0.46, mid: 0.40, high: 0.14, corr: 0.78 };

function score(m) {
  const d = [];
  const loudDb = Math.abs(m.dbfs - toDb(TARGET.rms));
  const sLoud = clamp(25 - Math.max(0, loudDb - 1) * 9, 0, 25);
  d.push({ item: '响度', got: `${m.dbfs.toFixed(1)}dBFS`, want: `${toDb(TARGET.rms).toFixed(1)}dBFS`, score: sLoud, weight: 25 });

  const sClip = m.clippedSamples === 0 ? 20 : clamp(20 - Math.log10(1 + m.clippedSamples) * 4, 0, 20);
  d.push({ item: '不削波', got: `${m.clippedSamples} 采样`, want: '0', score: sClip, weight: 20 });

  const crest = m.crestDb;
  const sDyn = crest >= 8 && crest <= 16 ? 15 : clamp(15 - Math.abs(crest - 12) * 1.6, 0, 15);
  d.push({ item: '动态', got: `${crest.toFixed(1)}dB`, want: '8–16dB', score: sDyn, weight: 15 });

  const dev = Math.abs(m.bands.low - TARGET.low) + Math.abs(m.bands.mid - TARGET.mid) + Math.abs(m.bands.high - TARGET.high);
  const sBand = clamp(20 - dev * 70, 0, 20);
  d.push({
    item: '频段平衡', want: `低${TARGET.low} 中${TARGET.mid} 高${TARGET.high}`,
    got: `低${m.bands.low.toFixed(2)} 中${m.bands.mid.toFixed(2)} 高${m.bands.high.toFixed(2)}`, score: sBand, weight: 20
  });

  const sWidth = m.corr >= 0.55 && m.corr <= 0.93 ? 10 : clamp(10 - Math.abs(m.corr - TARGET.corr) * 25, 0, 10);
  d.push({ item: '立体声宽度', got: `相关度 ${m.corr.toFixed(2)}`, want: '0.55–0.93', score: sWidth, weight: 10 });

  const sSilent = m.silentSegments === 0 ? 10 : clamp(10 - m.silentSegments * 2, 0, 10);
  d.push({ item: '无静音段', got: `${m.silentSegments} 段`, want: '0', score: sSilent, weight: 10 });

  const total = Math.round(d.reduce((a, b) => a + b.score, 0));
  return { score: total, details: d };
}

/* ---------------- 母带处理 ---------------- */

function masterFile(inFile, outFile, opts = {}) {
  const targetRms = opts.targetRms ?? TARGET.rms;
  const ceiling = opts.ceiling ?? 0.89;
  const w = wav.readWav(inFile);
  const sr = w.sampleRate;
  const L = Float32Array.from(w.channels[0]);
  const R = Float32Array.from(w.numChannels > 1 ? w.channels[1] : w.channels[0]);
  const stereo = w.numChannels > 1;
  dcBlock(L, sr);
  dcBlock(R, sr);

  // 1) 频段平衡：先量一次当前分布，再按偏差给 shelf / peaking
  if (opts.tone !== false) {
    const mono = new Float32Array(L.length);
    for (let i = 0; i < L.length; i++) mono[i] = (L[i] + R[i]) / 2;
    const b = bandBalance(mono, sr);
    const lowDb = clamp(toDb(TARGET.low / Math.max(1e-6, b.low)), -6, 4);
    const highDb = clamp(toDb(TARGET.high / Math.max(1e-6, b.high)), -3, 6);
    const midDb = clamp(-(lowDb + highDb) * 0.5, -3, 3);
    // 低音能量集中在 80–160Hz，用 peaking 直接打这个点，shelf 够不着
    if (Math.abs(lowDb) > 0.2) { applyBiquad(L, biquad('peaking', sr, 120, 0.9, lowDb)); applyBiquad(R, biquad('peaking', sr, 120, 0.9, lowDb)); }
    if (Math.abs(highDb) > 0.2) { applyBiquad(L, biquad('highshelf', sr, 5200, 0.7, highDb)); applyBiquad(R, biquad('highshelf', sr, 5200, 0.7, highDb)); }
    if (Math.abs(midDb) > 0.2) { applyBiquad(L, biquad('peaking', sr, 1200, 0.9, midDb)); applyBiquad(R, biquad('peaking', sr, 1200, 0.9, midDb)); }
  }

  // 1.5) 高频激励：给缺口补谐波"空气感"，比单纯拉高高频更耐听
  if (opts.excite !== false) {
    const mono2 = new Float32Array(L.length);
    for (let i = 0; i < L.length; i++) mono2[i] = (L[i] + R[i]) / 2;
    const lack = clamp((TARGET.high - bandBalance(mono2, sr).high) / TARGET.high, 0, 0.9);
    if (lack > 0.05) {
      const amount = clamp(lack * 0.3, 0, 0.22);
      const hiL = Float32Array.from(L); highpass(hiL, sr, 3000);
      const hiR = Float32Array.from(R); highpass(hiR, sr, 3000);
      for (let i = 0; i < L.length; i++) {
        L[i] += Math.tanh(hiL[i] * 2.6) * amount;
        R[i] += Math.tanh(hiR[i] * 2.6) * amount;
      }
    }
  }

  // 2) 立体声宽度：中置保持，侧边按需增减
  if (stereo && opts.width !== false) {
    const corr = correlation(L, R);
    const k = corr > 0.93 ? clamp(1 + (corr - 0.93) * 6, 1, 1.5) : corr < 0.55 ? clamp(0.7 + corr * 0.5, 0.5, 1) : 1;
    if (Math.abs(k - 1) > 0.01) {
      for (let i = 0; i < L.length; i++) {
        const mid = (L[i] + R[i]) * 0.5;
        const side = (L[i] - R[i]) * 0.5 * k;
        L[i] = mid + side;
        R[i] = mid - side;
      }
    }
  }

  // 3) 响度归一 → 4) 总线饱和 + 峰值限制
  let peak = 0;
  for (let i = 0; i < L.length; i++) {
    const a = Math.max(Math.abs(L[i]), Math.abs(R[i]));
    if (a > peak) peak = a;
  }
  let g = peak > 0 ? clamp(targetRms / rms(L), 0.35, 3.2) : 1;
  const drive = opts.drive ?? 1.08;
  let out = 0;
  for (let i = 0; i < L.length; i++) {
    let a = Math.tanh(L[i] * g * drive);
    let b = Math.tanh(R[i] * g * drive);
    L[i] = a; R[i] = b;
    const m = Math.max(Math.abs(a), Math.abs(b));
    if (m > out) out = m;
  }
  const lim = out > 0 ? ceiling / out : 1;
  if (lim < 1) for (let i = 0; i < L.length; i++) { L[i] *= lim; R[i] *= lim; }

  wav.writeWav(outFile, stereo ? [L, R] : [L], sr || SR_DEFAULT);
  return analyse(outFile);
}

/** 分析 + 评分，供流水线做发布门槛 */
function review(file) {
  const m = analyse(file);
  const s = score(m);
  return { ...m, ...s };
}

module.exports = { masterFile, analyse, score, review, dcBlock, TARGET, bandBalance, biquad, applyBiquad };
