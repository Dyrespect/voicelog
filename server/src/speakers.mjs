import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

/**
 * 区分说话人：基于 3D-Speaker CAM++（ONNX，约 28MB）+ sherpa-onnx 在本机计算 192 维声纹。
 * - 登记过的人（余弦 ≥ 0.55）直接命中，不跟当场临时编号抢人。
 * - 没登记的人只在这一场对话（5 分钟空档分段）里编号，不写库。
 * - 太短的句子（< 1 秒）声纹不准，沿用前一句说话人；长于 3.5 秒先用 pyannote 按说话人切分。
 */
const SAMPLE_RATE = 16000;
export const ENROLLED_SIM = 0.55;
export const SESSION_SIM = 0.6;
export const SESSION_GAP_MS = 5 * 60 * 1000;
const MIN_SEC = 1.0;
/** 认人最多取中间 15 秒，避免超长句子让推理内存池暴涨 */
const MAX_EMBED_SEC = 15;
const NEW_PERSON_SEC = 2.0;
const SPLIT_SEC = 3.5;
const CLAUSE_END = /[，。！？；：,.!?;:]$/;
const MAX_CLAUSE_MS = 6000;

export function cosine(a, b) {
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return dot / (Math.sqrt(na * nb) || 1);
}

function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / n);
}

export function mean(vectors) {
  const out = new Float32Array(vectors[0].length);
  for (const v of vectors) for (let i = 0; i < v.length; i += 1) out[i] += v[i] / vectors.length;
  return normalize(out);
}

function refVec(ref) {
  if (!ref) return null;
  if (ref instanceof Float32Array || Array.isArray(ref)) return ref;
  if (Array.isArray(ref.v) || ref.v instanceof Float32Array) return ref.v;
  return null;
}

const BAD_NAMES = new Set(['我', '其他人', '说话人', '新增', '主人', '我是', '我叫', '这个', '那个', '什么', '没有', '不是', '自己', '我们', '他们']);

/** 清洗模型或转写里的中文姓名（2–4 个汉字） */
export function cleanName(raw) {
  let s = String(raw || '').trim().replace(/^[「『"'“\s]+|[」』"'”\s。！？，、]+$/g, '');
  s = s.replace(/^(我是|我叫|这是|叫做|名叫)/, '');
  s = s.replace(/(同学|老师|先生|女士)$/g, '');
  if (s.length > 4) {
    const head = /^[\u4e00-\u9fff]{2,4}/.exec(s);
    s = head ? head[0] : '';
  }
  if (!/^[\u4e00-\u9fff]{2,4}$/.test(s) || BAD_NAMES.has(s) || s.startsWith('说话')) return '';
  return s;
}

/** 没叫到模型时，从“我是陈默，沉默的默”里先抓住名字 */
export function guessName(text) {
  const m = /我(?:是|叫)\s*([\u4e00-\u9fff]{2,4})/.exec(String(text || ''));
  return m ? cleanName(m[1]) : '';
}

export function loadPrints(obj) {
  const out = {};
  for (const [id, raw] of Object.entries(obj || {})) {
    const v = Array.isArray(raw) ? raw : raw?.v;
    if (!Array.isArray(v) || !v.length) continue;
    const name = Array.isArray(raw) ? '' : (cleanName(raw?.name) || '');
    out[id] = { v: Float32Array.from(v), name };
  }
  return out;
}

export function savePrints(prints) {
  return Object.fromEntries(Object.entries(prints).map(([id, p]) => [id, { v: Array.from(p.v), name: p.name || '' }]));
}

/** 板子声纹页上的名单。永远有「我」和「新增」。 */
export function peoplePayload(prints) {
  const me = prints?.['我'];
  const list = [{ id: '我', name: me?.name || '', enrolled: !!me }];
  for (const [id, p] of Object.entries(prints || {})) {
    if (id === '我') continue;
    list.push({ id, name: p.name || id, enrolled: true });
  }
  list.push({ id: '', name: '新增', enrolled: false });
  return list;
}

export function createEmbedder(modelPath) {
  const sherpa = require('sherpa-onnx-node');
  const extractor = new sherpa.SpeakerEmbeddingExtractor({ model: modelPath, numThreads: 1, debug: false });
  return (pcm) => {
    const max = MAX_EMBED_SEC * SAMPLE_RATE * 2;
    if (pcm.length > max) {
      const from = Math.floor((pcm.length - max) / 4) * 2;
      pcm = pcm.subarray(from, from + max);
    }
    const n = pcm.length / 2;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    const stream = extractor.createStream();
    stream.acceptWaveform({ sampleRate: SAMPLE_RATE, samples });
    return normalize(extractor.compute(stream));
  };
}

export function createSpeakerBook({
  embed, enrolled = () => ({}), threshold = SESSION_SIM, enrolledThreshold = ENROLLED_SIM,
  sessionGapMs = SESSION_GAP_MS, log = null,
}) {
  const people = [];
  let last = '';
  let lastMs = 0;
  return {
    identify(pcm, atMs = 0) {
      if (atMs && lastMs && atMs - lastMs > sessionGapMs) {
        people.length = 0;
        last = '';
      }
      if (atMs) lastMs = atMs;
      const durSec = pcm.length / 2 / SAMPLE_RATE;
      if (durSec < MIN_SEC) return last || '其他人';
      const v = embed(pcm);
      const shortOne = durSec < NEW_PERSON_SEC;
      const enrolledEntries = Object.entries(enrolled())
        .map(([name, ref]) => [name, refVec(ref)])
        .filter(([, vec]) => vec);

      let best = '';
      let bestSim = -1;
      for (const [name, vec] of enrolledEntries) {
        const sim = cosine(v, vec);
        if (sim >= enrolledThreshold && sim > bestSim) { best = name; bestSim = sim; }
      }
      if (!best) {
        for (const p of people) {
          const sim = cosine(v, p.centroid);
          if (sim >= threshold && sim > bestSim) { best = p.name; bestSim = sim; }
        }
        if (!best && shortOne) {
          const relaxed = threshold - 0.1;
          const enrolledRelaxed = Math.min(enrolledThreshold, relaxed);
          for (const [name, vec] of enrolledEntries) {
            const sim = cosine(v, vec);
            if (sim >= enrolledRelaxed && sim > bestSim) { best = name; bestSim = sim; }
          }
          for (const p of people) {
            const sim = cosine(v, p.centroid);
            if (sim >= relaxed && sim > bestSim) { best = p.name; bestSim = sim; }
          }
          if (!best) best = '其他人';
        }
        const hit = people.find((p) => p.name === best);
        if (hit && !shortOne) {
          hit.centroid = mean([hit.centroid, hit.centroid, hit.centroid, v]);
          hit.count += 1;
        } else if (!best) {
          best = `说话人${people.length + 2}`;
          people.push({ name: best, centroid: v, count: 1 });
        }
      }
      last = best;
      if (log) {
        const sims = [
          ...enrolledEntries.map(([n, r]) => [n, cosine(v, r)]),
          ...people.map((p) => [p.name, cosine(v, p.centroid)]),
        ];
        log(`${best} ${durSec.toFixed(1)}s ${sims.map(([n, s]) => `${n}=${s.toFixed(2)}`).join(' ')}`);
      }
      return best;
    },
    embed,
  };
}

export const DEFAULT_MODEL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models', 'campplus_zh.onnx');

export function createDiarizer({ segmentationModel, embeddingModel }) {
  const sherpa = require('sherpa-onnx-node');
  const sd = new sherpa.OfflineSpeakerDiarization({
    segmentation: { pyannote: { model: segmentationModel, windowShiftRatio: 0.5 }, numThreads: 2 },
    embedding: { model: embeddingModel, numThreads: 2 },
    clustering: { numClusters: -1, threshold: 0.7 },
    minDurationOn: 0.3,
    minDurationOff: 0.5,
  });
  return (pcm) => {
    const n = pcm.length / 2;
    const samples = new Float32Array(n);
    for (let i = 0; i < n; i += 1) samples[i] = pcm.readInt16LE(i * 2) / 32768;
    return sd.process(samples).map((x) => ({ start: x.start, end: x.end, speaker: x.speaker }));
  };
}

export function splitBySpeaker({ sentence, pcm, pcmStartMs, book, diarize }) {
  const whole = () => [{ startMs: sentence.startMs, endMs: sentence.endMs, text: sentence.text, speaker: book.identify(pcm, sentence.startMs) }];
  const durSec = pcm.length / 2 / SAMPLE_RATE;
  if (!diarize || durSec < SPLIT_SEC || !sentence.words?.length) return whole();
  const segs = diarize(pcm);
  const locals = [...new Set(segs.map((x) => x.speaker))];
  if (locals.length <= 1) return whole();

  const nameOf = new Map();
  for (const k of locals) {
    const parts = segs.filter((x) => x.speaker === k).map((x) => pcm.subarray(Math.floor(x.start * SAMPLE_RATE) * 2, Math.floor(x.end * SAMPLE_RATE) * 2));
    nameOf.set(k, book.identify(Buffer.concat(parts), sentence.startMs));
  }
  const who = sentence.words.map((w) => {
    const a = (w.startMs - pcmStartMs) / 1000;
    const b = (w.endMs - pcmStartMs) / 1000;
    let best = null;
    let bestScore = -Infinity;
    for (const x of segs) {
      const overlap = Math.min(b, x.end) - Math.max(a, x.start);
      const score = overlap > 0 ? overlap : -Math.min(Math.abs(a - x.end), Math.abs(x.start - b));
      if (score > bestScore) { bestScore = score; best = x; }
    }
    return nameOf.get(best.speaker);
  });
  const words = sentence.words;
  let from = 0;
  words.forEach((w, i) => {
    if (!CLAUSE_END.test(w.text) && i < words.length - 1) return;
    if (words[i].endMs - words[from].startMs <= MAX_CLAUSE_MS) {
      const total = new Map();
      for (let j = from; j <= i; j += 1) total.set(who[j], (total.get(who[j]) || 0) + Math.max(1, words[j].endMs - words[j].startMs));
      const top = [...total].sort((x, y) => y[1] - x[1])[0][0];
      for (let j = from; j <= i; j += 1) who[j] = top;
    }
    from = i + 1;
  });
  const out = [];
  sentence.words.forEach((w, i) => {
    const last = out[out.length - 1];
    if (last && last.speaker === who[i]) {
      last.text += w.text;
      last.endMs = w.endMs;
    } else {
      out.push({ startMs: w.startMs, endMs: w.endMs, text: w.text, speaker: who[i] });
    }
  });
  return out;
}

export const DEFAULT_SEGMENTATION_MODEL = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'models', 'segmentation.onnx');

export function shortWho(speaker) {
  if (!speaker) return '';
  const m = /^说话人(\d+)$/.exec(speaker);
  if (m) return `${'〇一二三四五六七八九十'[Number(m[1])] ?? m[1]}号`;
  if (speaker === '其他人') return '其他';
  return speaker;
}
