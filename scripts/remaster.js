'use strict';
/**
 * 给已发布的作品补做母带处理，并把音效评分写回曲库。
 *
 * 母带链（scripts/lib/mastering.js）：低频清理 → 频段平衡 → 高频激励 →
 * 立体声宽度 → 响度归一 → 饱和限幅，最后按六项指标打分。
 *
 * WAV 来源优先复用 build/wav 下按种子命名的成品（同种子必然同曲，无需重渲染）；
 * 缺失时再按种子现场渲染一遍。
 *
 *   node scripts/remaster.js              # 处理全部作品
 *   node scripts/remaster.js --min=88     # 指定音效门槛，低于门槛的不写入曲库
 *   node scripts/remaster.js --only=id1,id2
 *   node scripts/remaster.js --dry        # 只预览分数，不改动任何文件
 */
const fs = require('fs');
const path = require('path');
const engine = require('./lib/compose-engine');
const composition = require('./compose-song');
const { toMp3 } = require('./lib/ffmpeg');
const mastering = require('./lib/mastering');
const wav = require('./lib/wav');
const { computePeaks } = require('./compose-instrumental');

const ROOT = path.join(__dirname, '..');
const WAV_DIR = path.join(ROOT, 'build', 'wav');
const AUDIO_DIR = path.join(ROOT, 'public', 'audio');
const DATA_FILE = path.join(ROOT, 'data', 'tracks.json');

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    out[k] = v === undefined ? '1' : v;
  }
  return out;
}

/** 专用作曲的两首不走通用引擎 */
const SPECIAL = {
  'world-in-sync': () => composition.build({ vocal: false }).file,
  'starfield-overture': () => require('./compose-instrumental').build().file
};

function sourceWav(track) {
  if (SPECIAL[track.id]) return SPECIAL[track.id]();
  const seed = track.generatedBy && track.generatedBy.seed;
  if (!seed) return null;
  const cached = path.join(WAV_DIR, `${seed}.wav`);
  if (fs.existsSync(cached)) return cached;
  const kind = seed.includes('-song-') ? 'song' : 'instrumental';
  const plan = engine.plan(seed, kind);
  return engine.render(plan, { outFile: cached, vocal: false }).file;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  const min = Number(args.min ?? 0);
  const only = args.only ? String(args.only).split(',') : null;
  const dry = !!args.dry;

  const db = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  const targets = (db.tracks || []).filter((t) => !only || only.includes(t.id));
  console.log(`=== 母带重制：${targets.length} 首 ===`);

  let done = 0;
  const skipped = [];
  for (const t of targets) {
    const src = sourceWav(t);
    if (!src || !fs.existsSync(src)) { console.warn(`  跳过 ${t.id}：找不到可复现的 WAV`); skipped.push(t.id); continue; }

    const out = path.join(WAV_DIR, `${t.id}-master.wav`);
    const metrics = mastering.masterFile(src, out);
    const s = mastering.score(metrics);
    const flag = s.score >= Math.max(min, 85) ? '✔' : '！';
    console.log(`  ${flag} ${t.title.zh.padEnd(10)} ${String(s.score).padStart(3)} 分　` + s.details.map((d) => `${d.item}${d.score.toFixed(0)}`).join(' '));
    if (s.score < min) { skipped.push(t.id); continue; }
    if (dry) continue;

    const mp3Abs = path.join(ROOT, 'public', t.audio);
    toMp3(out, mp3Abs, {
      title: `${t.title.zh} ${t.title.en}`,
      artist: '寰宇音乐台',
      album: '寰宇原创音乐集',
      genre: (t.genre && t.genre.en) || 'Instrumental',
      date: String(new Date().getFullYear()),
      comment: '由寰宇音乐台 AI 作曲引擎实时合成并母带处理的纯音乐',
      cover: path.join(ROOT, 'public', t.cover)
    }, '192k');

    const w = wav.readWav(out);
    t.peaks = computePeaks(w.channels, w.sampleRate, metrics.durationSec, 240);
    t.duration = Math.round(metrics.durationSec * 10) / 10;
    t.audioScore = s.score;
    done++;
  }

  if (!dry) {
    db.updatedAt = new Date().toISOString();
    fs.writeFileSync(DATA_FILE, JSON.stringify(db, null, 2), 'utf8');
  }
  console.log(`\n=== 完成：${dry ? '预览' : '重制'} ${done} 首${skipped.length ? '，跳过 ' + skipped.length + ' 首' : ''} ===`);
  if (!dry) console.log('  提示：本地服务需重启才会读到新曲库（npm start）');
}

main();
