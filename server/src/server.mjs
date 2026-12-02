import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { decodeFrame } from './adpcm.mjs';
import { createAgentTools } from './agent.mjs';
import { asrOptsFromConfig, openAsr, testAsr } from './asr.mjs';
import { createConfigStore, detectLanAddresses } from './config.mjs';
import { createConvs, createTitler, testLlm } from './convs.mjs';
import { beijingDate, beijingIso, buildDayReport, createDayLog, createDayStats } from './daylog.mjs';
import { createDictation, groupSessions } from './dictate.mjs';
import { createGate, rmsOf } from './gate.mjs';
import { openPrintStore } from './printsStore.mjs';
import {
  DEFAULT_MODEL, DEFAULT_SEGMENTATION_MODEL, ENROLLED_SIM, SESSION_GAP_MS,
  cleanName, createDiarizer, createEmbedder, createSpeakerBook, guessName,
  loadPrints, mean, peoplePayload, savePrints, shortWho, splitBySpeaker,
} from './speakers.mjs';
import { createDynamicStorage, testStorage } from './storage.mjs';
import { createTranscriber } from './transcriber.mjs';
import { DEFAULT_VAD_MODEL, createVadDetector, createVadGate } from './vad.mjs';
import { attachXiaozhi, boardOf, deviceName, otaResponse } from './xiaozhi.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_DIR = path.resolve(HERE, '..');
const PUBLIC_DIR = path.join(SERVER_DIR, 'public');

const NAME_SYSTEM = `下面是一段声纹登记时说的话，可能有识别错的字。请抽出这个人的姓名。
规则：
- “我是陈默，沉默的默” → 陈默。后面那句是在解释哪个字。
- “我叫小红，红是红色的红” → 小红。
- 只要姓名，2到4个汉字。不要“我是”，不要头衔。话里没出现的人不要编。
- 没说出姓名就留空。
只输出 JSON：{"name":"陈默"} 或 {"name":""}`;

function parseJsonl(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 忽略坏行 */ }
  }
  return out;
}

function readBodyJson(req, maxBytes = 512 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { reject(new Error('JSON 格式错误')); }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extraHeaders });
  res.end(JSON.stringify(obj));
}

function safeTokenEqual(given, expected) {
  if (!given || !expected) return false;
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && timingSafeEqual(a, b);
}

function extractToken(req, url) {
  const auth = req.headers.authorization || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return url.searchParams.get('token') || url.searchParams.get('k') || '';
}

function resolvePublicUrls(req, cfg) {
  const base = cfg.server.basePath;
  const proto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${cfg.server.port}`).split(',')[0].trim();
  const publicBase = cfg.server.publicBase || `${proto}://${host}${base}`;
  const wsProto = publicBase.startsWith('https://') ? 'wss://' : 'ws://';
  const publicWs = cfg.server.publicWs || `${publicBase.replace(/^https?:\/\//, wsProto)}/xiaozhi/ws`;
  return { publicBase, publicWs };
}

export async function createVoiceLogServer({ serverDir = SERVER_DIR, env = process.env, configFile = null, log = console } = {}) {
  const configStore = createConfigStore({ serverDir, env, configFile });
  const cfg = () => configStore.get();
  const BASE = cfg().server.basePath;
  const storage = createDynamicStorage(() => cfg().storage);

  const prefixOf = () => cfg().storage.prefix || 'voicelog/';
  const asrOpts = () => asrOptsFromConfig(cfg().asr);
  const llmOpts = () => ({
    enabled: cfg().llm.enabled,
    baseUrl: cfg().llm.baseUrl,
    apiKey: configStore.effectiveLlmKey(),
    model: cfg().llm.model,
  });

  let agentTools = null;
  const daylog = createDayLog({ cos: storage, prefix: prefixOf(), flushMs: cfg().server.flushMs, log });
  const dayStats = createDayStats({ cos: storage, prefix: prefixOf(), flushMs: cfg().server.flushMs, log });
  const convs = createConvs({
    cos: storage,
    prefix: prefixOf(),
    flushMs: cfg().server.flushMs,
    titler: createTitler(llmOpts),
    onTitled: (ev) => agentTools?.notifyWebhook('conversation.titled', ev),
    log,
  });
  const convTimer = setInterval(() => convs.tick(), 30000);
  convTimer.unref();

  const dictation = createDictation({
    cos: storage,
    prefix: prefixOf(),
    flushMs: cfg().server.flushMs,
    getAsrOpts: asrOpts,
    onSessionDone: (sess) => agentTools?.notifyWebhook('dictation.done', sess),
    log,
  });

  const status = { devices: new Map(), started: Date.now() };
  /** 尚未登记、尝试连接过 OTA 的板子：mac -> { mac, userAgent, board, ip, lastSeenAt, count } */
  const pendingDevices = new Map();
  const statusLog = new Map();
  const floors = new Map();
  const xiaozhiLinks = new Map();

  // 可选本地 ONNX 模型：没装也能照常转写，后台明确显示哪些模型已就绪
  const modelPaths = {
    vad: env.VAD_MODEL || path.join(cfg().paths.modelsDir, 'silero_vad.onnx'),
    speaker: env.SPEAKER_MODEL || path.join(cfg().paths.modelsDir, 'campplus_zh.onnx'),
    segmentation: env.SEGMENTATION_MODEL || path.join(cfg().paths.modelsDir, 'segmentation.onnx'),
  };
  let embed = null;
  let diarize = null;
  try {
    if (fs.existsSync(modelPaths.speaker)) embed = createEmbedder(modelPaths.speaker);
    else if (fs.existsSync(DEFAULT_MODEL)) embed = createEmbedder(DEFAULT_MODEL);
  } catch (err) {
    log.error(`[spk] 声纹模型没加载（不影响基础转写）：${err.message}`);
  }
  try {
    const segPath = fs.existsSync(modelPaths.segmentation) ? modelPaths.segmentation : DEFAULT_SEGMENTATION_MODEL;
    const spkPath = fs.existsSync(modelPaths.speaker) ? modelPaths.speaker : DEFAULT_MODEL;
    if (embed && fs.existsSync(segPath)) diarize = createDiarizer({ segmentationModel: segPath, embeddingModel: spkPath });
  } catch (err) {
    log.error(`[spk] 分段模型没加载（长句不按人切）：${err.message}`);
  }

  const vadDetectors = new Map();
  function vadDetectorFor(device) {
    let detector = vadDetectors.get(device);
    if (!detector) {
      const mPath = fs.existsSync(modelPaths.vad) ? modelPaths.vad : DEFAULT_VAD_MODEL;
      detector = createVadDetector({ model: mPath });
      vadDetectors.set(device, detector);
    }
    detector.reset();
    detector.clear();
    return detector;
  }

  const printStore = openPrintStore(cfg().paths.dbFile);
  let voiceprints = printStore.read();
  let printWrite = Promise.resolve();

  function logPrints(why) {
    const shown = Object.entries(voiceprints).map(([id, p]) => (p.name && p.name !== id ? `${id}（${p.name}）` : id));
    log.log(`[spk] ${why}：${shown.join('、') || '无'}`);
  }

  const speakerBooks = new Map();
  function speakerBook(device, date) {
    const key = `${device}|${date}`;
    if (!speakerBooks.has(key)) {
      for (const k of speakerBooks.keys()) if (k.startsWith(`${device}|`)) speakerBooks.delete(k);
      speakerBooks.set(key, createSpeakerBook({
        embed,
        enrolled: () => Object.fromEntries(Object.entries(voiceprints).map(([id, p]) => [id, p.v])),
        threshold: cfg().vad.speakerThreshold,
        enrolledThreshold: ENROLLED_SIM,
        sessionGapMs: SESSION_GAP_MS,
        log: (line) => log.log(`[spk] ${device} ${line}`),
      }));
    }
    return speakerBooks.get(key);
  }

  function latestFirmware(board, publicBase) {
    try {
      const dir = cfg().paths.firmwareDir;
      let file = path.join(dir, `latest-${board}.json`);
      if (!fs.existsSync(file) && board === 'voicelog-stick-s3') file = path.join(dir, 'latest.json');
      const m = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!m.version || !/^[\w.-]+\.bin$/.test(m.file || '')) return null;
      return { version: m.version, url: `${publicBase}/xiaozhi/firmware/${m.file}` };
    } catch {
      return null;
    }
  }

  function transcribeEnroll(pcm) {
    return new Promise((resolve) => {
      let text = '';
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve(text.trim());
      };
      const asr = openAsr({ ...asrOpts(), sampleRate: 16000 }, {
        onSentence: (s) => { text += s.text; },
        onError: (detail) => log.error(`[spk] 登记转写失败：${detail}`),
        onDone: done,
      });
      const chunk = 3200;
      for (let i = 0; i < pcm.length; i += chunk) asr.send(pcm.subarray(i, Math.min(pcm.length, i + chunk)));
      asr.finish();
      setTimeout(done, 12000).unref();
    });
  }

  async function nameFromSpeech(text) {
    const local = guessName(text);
    const l = llmOpts();
    if (!text || !l.enabled || !l.apiKey) return local;
    try {
      const url = l.baseUrl.endsWith('/chat/completions') ? l.baseUrl : `${l.baseUrl}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l.apiKey}` },
        body: JSON.stringify({
          model: l.model || 'qwen-flash',
          temperature: 0,
          response_format: { type: 'json_object' },
          messages: [{ role: 'system', content: NAME_SYSTEM }, { role: 'user', content: text }],
        }),
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const out = JSON.parse(data.choices?.[0]?.message?.content || '{}');
      return cleanName(out.name) || local;
    } catch (err) {
      log.error(`[spk] 听名字失败：${err.message}`);
      return local;
    }
  }

  function persistVoiceprints(next, opts = {}) {
    const job = printWrite.then(async () => {
      printStore.writeAll(next, opts);
      voiceprints = next;
      try {
        await storage.putText(`${prefixOf()}voiceprints.json`, JSON.stringify(savePrints(voiceprints)), 'application/json');
      } catch (err) {
        log.error(`[spk] 声纹备份失败（本地 SQLite 已保存）：${err.message}`);
      }
    });
    printWrite = job.catch(() => {});
    return job;
  }

  function isAdmin(req, url) {
    if (!cfg().auth.requireAdminAuth) return true;
    const t = extractToken(req, url);
    return safeTokenEqual(t, cfg().auth.adminToken);
  }
  function isDeviceAuth(req, url) {
    const t = extractToken(req, url);
    return safeTokenEqual(t, cfg().auth.deviceToken) || safeTokenEqual(t, cfg().auth.adminToken);
  }
  function isTalkAuth(req, url) {
    if (!cfg().auth.requireAdminAuth) return true;
    const t = extractToken(req, url);
    return safeTokenEqual(t, cfg().auth.talkToken) || safeTokenEqual(t, cfg().auth.adminToken);
  }

  function startSession(ws, device, live = () => {}, attribute = (s) => [s]) {
    const st = { device, connectedAt: Date.now(), lastFrameAt: 0, frames: 0, sentences: 0, lastText: '', errors: 0 };
    status.devices.set(device, st);
    const tr = createTranscriber({
      getAsrOpts: asrOpts,
      onSentence: (sentence) => {
        st.sentences += 1;
        st.lastText = sentence.text;
        let parts = [sentence];
        try { parts = attribute(sentence); } catch (err) { log.error(`[spk] ${err.message}`); }
        for (const p of parts) {
          const line = { startMs: p.startMs, endMs: p.endMs, text: p.text, device };
          if (p.speaker) line.speaker = p.speaker;
          if (p.speaker && voiceprints[p.speaker]?.name) line.name = voiceprints[p.speaker].name;
          daylog.add(line);
          convs.add(line);
        }
        if (parts.length > 1) parts.forEach((p) => live(p.text, true, p.speaker));
        else live(sentence.text, true, parts[0]?.speaker);
      },
      onPartial: (text) => live(text, false),
      onError: (detail) => {
        st.errors += 1;
        log.error(`[asr] ${device} ${detail}`);
      },
    });

    const onStatus = (s) => {
      st.status = { ...s, at: beijingIso(Date.now()) };
      const now = Date.now();
      const last = statusLog.get(device) || { at: 0, dropped: 0, netResets: 0 };
      if (now - last.at > 5 * 60000 || (s.droppedSec ?? 0) > last.dropped || (s.netResets ?? 0) > last.netResets) {
        statusLog.set(device, { at: now, dropped: s.droppedSec ?? 0, netResets: s.netResets ?? 0 });
        log.log(`[status] ${device} ${JSON.stringify(s)}`);
      }
    };

    const onFrame = (tsMs) => {
      st.frames += 1;
      st.lastFrameAt = Date.now();
      st.lastAudioAt = tsMs;
    };

    log.log(`[ws] ${device} 连上`);
    ws.on('close', (code, reason) => {
      tr.close();
      st.disconnectedAt = Date.now();
      const secs = Math.round((st.disconnectedAt - st.connectedAt) / 1000);
      log.log(`[ws] ${device} 断了：code=${code} ${String(reason || '')} 连了 ${secs} 秒，收到 ${st.frames} 帧`);
    });
    ws.on('error', (err) => log.error(`[ws] ${device} ${err.message}`));
    return { st, tr, onStatus, onFrame };
  }

  function legacySession(ws, device) {
    const { tr, onStatus, onFrame } = startSession(ws, device);
    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        try { onStatus(JSON.parse(String(data))); } catch { /* 忽略 */ }
        return;
      }
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      if (buf.length < 14) return;
      const ts = Number(buf.readBigUInt64LE(0));
      const body = buf.subarray(8);
      const pcm = body.length === 3200 ? body : decodeFrame(body);
      onFrame(ts);
      tr.push(ts, pcm);
    });
  }

  function xiaozhiSession(ws, req, device) {
    let lastPartialAt = 0;
    const live = (text, final, speaker) => {
      const now = Date.now();
      if (!final && now - lastPartialAt < 500) return;
      lastPartialAt = now;
      if (ws.readyState === ws.OPEN) {
        const extra = final ? { recordedSec: Math.round(dayStats.recordedMs(beijingDate(now), device) / 1000) } : {};
        const who = shortWho(speaker);
        if (who) extra.who = who;
        ws.send(JSON.stringify({ type: 'voicelog', live: text, final, at: beijingIso(now).slice(11, 19), ...extra }));
      }
    };
    const recent = [];
    const vadFrames = new Set();
    const vadOrder = [];
    const checkVadMiss = (sentence, frames) => {
      if (cfg().vad.mode !== 'shadow' || !vadGate || !frames.length) return;
      const hit = frames.filter((f) => vadFrames.has(f.tsMs)).length;
      if (hit / frames.length >= 0.5) return;
      dayStats.addVadMiss(device, sentence.startMs);
    };
    const attribute = (sentence) => {
      const frames = recent.filter((f) => f.tsMs + f.durMs > sentence.startMs - 100 && f.tsMs < sentence.endMs + 100);
      checkVadMiss(sentence, frames);
      if (!embed || !frames.length) return [sentence];
      return splitBySpeaker({
        sentence,
        pcm: Buffer.concat(frames.map((f) => f.pcm)),
        pcmStartMs: frames[0].tsMs,
        book: speakerBook(device, beijingDate(sentence.startMs)),
        diarize,
      });
    };

    let enrolling = null;
    let xz = null;
    const finishEnroll = async () => {
      const e = enrolling;
      enrolling = null;
      if (!e) return;
      clearTimeout(e.timer);
      const fail = (reason) => {
        xz?.send({ enroll: 'fail', reason, people: peoplePayload(voiceprints) });
        log.log(`[spk] ${device} 记“${e.slot || '新的人'}”没成：${reason}`);
      };
      const all = e.pcm.length ? Buffer.concat(e.pcm) : Buffer.alloc(0);
      if (!embed || all.length < 3 * 32000) {
        fail(all.length < 3 * 32000 ? '没听清' : '没有声纹模型');
        return;
      }
      const vectors = [];
      if (all.length < 6 * 32000) vectors.push(embed(all));
      else for (let off = 0; off + 96000 <= all.length; off += 96000) vectors.push(embed(all.subarray(off, off + 96000)));
      const vector = mean(vectors);
      const tell = (id, display) => {
        xz?.send({ enroll: 'ok', id, name: display || '', people: peoplePayload(voiceprints) });
      };
      const hearName = async () => {
        const text = await transcribeEnroll(all);
        return guessName(text) || await nameFromSpeech(text);
      };
      if (e.slot) {
        if (e.slot !== '我' && !voiceprints[e.slot]) { fail('没有这个人'); return; }
        const id = e.slot === '我' ? '我' : e.slot;
        const display = voiceprints[id]?.name || (id === '我' ? '' : id);
        try { await persistVoiceprints({ ...voiceprints, [id]: { v: vector, name: display } }); } catch {
          fail('没存上');
          return;
        }
        tell(id, display);
        hearName().then(async (heard) => {
          if (!heard || heard === (voiceprints[id]?.name || '')) return;
          await persistVoiceprints({ ...voiceprints, [id]: { v: vector, name: heard } });
          tell(id, heard);
        }).catch(() => {});
        return;
      }
      let heard = '';
      try { heard = await hearName(); } catch { /* */ }
      if (!heard || heard === '新增' || heard === '其他人' || heard.startsWith('说话人')) { fail('没听清名字'); return; }
      try { await persistVoiceprints({ ...voiceprints, [heard]: { v: vector, name: heard } }); } catch {
        fail('没存上');
        return;
      }
      tell(heard, heard);
    };
    const startEnroll = (slot = '我', startMs = Date.now(), seconds = 15) => {
      if (!embed) return false;
      if (enrolling) clearTimeout(enrolling.timer);
      enrolling = { slot: String(slot), startMs, endMs: startMs + seconds * 1000, pcm: [], timer: setTimeout(() => { finishEnroll(); }, (seconds + 10) * 1000) };
      return true;
    };
    const cancelEnroll = () => {
      if (!enrolling) return;
      clearTimeout(enrolling.timer);
      enrolling = null;
    };
    const takeForEnroll = (tsMs, pcm) => {
      if (!enrolling || tsMs < enrolling.startMs || tsMs > enrolling.endMs) return false;
      if (rmsOf(pcm) > 200) enrolling.pcm.push(pcm);
      return true;
    };

    const session = startSession(ws, device, live, attribute);
    session.st.startEnroll = startEnroll;
    const toAsr = (tsMs, pcm, durMs) => {
      dayStats.addAsr(device, tsMs, durMs);
      recent.push({ tsMs, pcm, durMs });
      while (recent.length && recent[recent.length - 1].tsMs - recent[0].tsMs > 180000) recent.shift();
      session.tr.push(tsMs, pcm);
    };
    let vadGate = null;
    const vadModeNow = cfg().vad.mode;
    if (vadModeNow !== 'off') {
      try {
        vadGate = createVadGate({
          detector: vadDetectorFor(device),
          onPass: (tsMs, pcm, durMs) => {
            dayStats.addVad(device, tsMs, durMs);
            if (cfg().vad.mode === 'on') { toAsr(tsMs, pcm, durMs); return; }
            vadFrames.add(tsMs);
            vadOrder.push(tsMs);
            while (vadOrder.length && vadOrder[0] < tsMs - 180000) vadFrames.delete(vadOrder.shift());
          },
        });
      } catch (err) {
        log.error(`[vad] 认人声模型未加载，使用底噪门限：${err.message}`);
      }
    }
    const useVad = vadModeNow === 'on' && vadGate;
    const gate = createGate({ floor: floors.get(device), onPass: useVad ? () => {} : toAsr });
    session.st.gate = gate;
    xz = attachXiaozhi(ws, req, {
      onAudio: (tsMs, pcm, durMs) => {
        session.onFrame(tsMs);
        if (takeForEnroll(tsMs, pcm)) return;
        dayStats.add(device, tsMs, durMs);
        gate.push(tsMs, pcm, durMs);
        if (vadGate) {
          try { vadGate.push(tsMs, pcm, durMs); } catch (err) {
            log.error(`[vad] ${device} 出错，回退底噪门限：${err.message}`);
            vadGate = null;
          }
        }
      },
      onStatus: (s) => {
        if (s.type === 'enroll') {
          const slot = Object.prototype.hasOwnProperty.call(s, 'name') ? String(s.name ?? '') : '我';
          startEnroll(slot, xz.toEpoch(s.start_ms ?? s.boot_ms), Number(s.seconds) || 15);
        } else if (s.type === 'enroll_end') setTimeout(() => { finishEnroll(); }, 1500);
        else if (s.type === 'enroll_cancel') cancelEnroll();
        else if (s.type === 'people') xz?.send({ people: peoplePayload(voiceprints) });
        else session.onStatus(s);
      },
      onSnapshot: (jpeg) => {
        session.st.snapshot = { at: beijingIso(Date.now()), jpeg };
      },
      todayStats: () => ({ recordedSec: Math.round(dayStats.recordedMs(beijingDate(Date.now()), device) / 1000) }),
      log,
    });
    session.st.protocolVersion = xz.version;
    xiaozhiLinks.set(device, xz);
    ws.on('close', () => {
      if (xiaozhiLinks.get(device) === xz) xiaozhiLinks.delete(device);
      floors.set(device, gate.stats().floor);
    });
  }

  function devicesSnapshot() {
    return [...status.devices.values()].map((d) => ({
      device: d.device,
      online: !d.disconnectedAt || d.disconnectedAt < d.connectedAt,
      connectedAt: beijingIso(d.connectedAt),
      lastFrameAt: d.lastFrameAt ? beijingIso(d.lastFrameAt) : null,
      frames: d.frames,
      sentences: d.sentences,
      lastText: d.lastText || '',
      errors: d.errors,
      hasSnapshot: Boolean(d.snapshot),
      status: d.status ?? null,
      gate: d.gate ? d.gate.stats() : undefined,
    }));
  }

  function modelsSnapshot() {
    const check = (p, fallback) => fs.existsSync(p) || fs.existsSync(fallback);
    return {
      vad: { file: 'silero_vad.onnx', installed: check(modelPaths.vad, DEFAULT_VAD_MODEL), loaded: check(modelPaths.vad, DEFAULT_VAD_MODEL) },
      speaker: { file: 'campplus_zh.onnx', installed: check(modelPaths.speaker, DEFAULT_MODEL), loaded: Boolean(embed) },
      segmentation: { file: 'segmentation.onnx', installed: check(modelPaths.segmentation, DEFAULT_SEGMENTATION_MODEL), loaded: Boolean(diarize) },
    };
  }

  agentTools = createAgentTools({
    storage,
    prefixOf,
    daylog,
    convs,
    dayStats,
    dictation,
    getStatusSummary: () => {
      const today = beijingDate(Date.now());
      return {
        today,
        asrProvider: cfg().asr.provider,
        storageBackend: cfg().storage.backend,
        sentencesToday: daylog.count(today),
        todayStats: dayStats.summary(today),
        devices: devicesSnapshot(),
      };
    },
    getWebhookCfg: () => cfg().agent,
    log,
  });

  const STATIC_CONSOLE = {
    '': ['index.html', 'text/html; charset=utf-8'],
    'index.html': ['index.html', 'text/html; charset=utf-8'],
    'console.css': ['console.css', 'text/css; charset=utf-8'],
    'console.js': ['console.js', 'text/javascript; charset=utf-8'],
    'icon.png': ['talk-icon.png', 'image/png'],
  };
  const TALK_FILES = {
    '': ['talk.html', 'text/html; charset=utf-8'],
    'worklet.js': ['talk-worklet.js', 'text/javascript; charset=utf-8'],
    'icon.png': ['talk-icon.png', 'image/png'],
  };

  function servePublic(res, fileName, contentType) {
    fs.readFile(path.join(PUBLIC_DIR, fileName), (err, body) => {
      if (err) { res.writeHead(404).end('Not Found'); return; }
      res.writeHead(200, { 'content-type': contentType, 'cache-control': 'no-cache' });
      res.end(body);
    });
  }

  function readHotwordsText() {
    try { return fs.readFileSync(cfg().paths.hotwordsFile, 'utf8'); } catch { return ''; }
  }

  function parseHotwords(text) {
    return String(text || '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  }

  async function syncDashscopeHotwords(words) {
    const apiKey = cfg().asr.dashscopeApiKey;
    if (!apiKey) throw new Error('请先在「语音与 API」配置阿里百炼 API Key');
    if (!words.length) throw new Error('热词列表为空，请至少填写一个词');
    const vocabId = cfg().asr.vocabularyId || '';
    const vocabulary = words.map((text) => ({ text, weight: 4, lang: /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en' }));
    const input = vocabId
      ? { action: 'update_vocabulary', vocabulary_id: vocabId, vocabulary }
      : { action: 'create_vocabulary', target_model: cfg().asr.dashscopeModel || 'paraformer-realtime-v2', prefix: 'voicelog', vocabulary };
    const res = await fetch('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/customization', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'speech-biasing', input }),
      signal: AbortSignal.timeout(15000),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
    const id = vocabId || data?.output?.vocabulary_id || '';
    if (id && id !== cfg().asr.vocabularyId) configStore.update({ asr: { vocabularyId: id } });
    return { vocabularyId: id, count: words.length };
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://x');
      const pathname = url.pathname;
      if (BASE && pathname === BASE) {
        res.writeHead(301, { location: `${BASE}/${url.search}` }).end();
        return;
      }
      const strip = (p) => {
        if (!BASE) return p;
        if (p.startsWith(BASE + '/')) return p.slice(BASE.length);
        return null;
      };
      const rel = strip(pathname);
      if (rel === null) {
        if (BASE && pathname === '/') {
          res.writeHead(302, { location: `${BASE}/` }).end();
          return;
        }
        res.writeHead(404).end();
        return;
      }

      // ---------- 小智 / ESP32 OTA ----------
      if (rel === '/xiaozhi/ota/' || rel === '/xiaozhi/ota') {
        const mac = String(req.headers['device-id'] || '').toLowerCase().trim();
        const ua = String(req.headers['user-agent'] || '');
        const c = cfg();
        const allowed = c.devices.allowAll || (mac && c.devices.whitelist.includes(mac));
        if (!allowed) {
          if (mac) {
            const prev = pendingDevices.get(mac);
            pendingDevices.set(mac, {
              mac,
              userAgent: ua,
              board: boardOf(ua),
              ip: req.socket.remoteAddress || '',
              lastSeenAt: beijingIso(Date.now()),
              count: (prev?.count || 0) + 1,
            });
          }
          log.log(`[ota] 未登记板子请求接入：${mac || '（无 Device-Id）'} — 可在管理后台一键放行`);
          sendJson(res, 403, { error: 'device not registered', hint: '请打开管理后台「设备与硬件」一键允许接入，或开启局域网开放接入' });
          return;
        }
        req.resume();
        const { publicBase, publicWs } = resolvePublicUrls(req, c);
        const firmware = latestFirmware(boardOf(ua), publicBase);
        log.log(`[ota] ${mac || 'open'} 领取地址 → ${publicWs}`);
        sendJson(res, 200, otaResponse({ wsUrl: publicWs, token: c.auth.deviceToken, firmware }));
        return;
      }

      const fw = rel.match(/^\/xiaozhi\/firmware\/([\w.-]+\.bin)$/);
      if (req.method === 'GET' && fw) {
        const file = path.join(cfg().paths.firmwareDir, fw[1]);
        fs.stat(file, (err, st) => {
          if (err) { res.writeHead(404).end(); return; }
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': st.size });
          fs.createReadStream(file).pipe(res);
        });
        return;
      }

      if (rel === '/xiaozhi/enroll' && req.method === 'POST') {
        if (!isDeviceAuth(req, url) && !isAdmin(req, url)) { res.writeHead(401).end(); return; }
        const device = url.searchParams.get('device') || [...xiaozhiLinks.keys()][0];
        const st = status.devices.get(device);
        const named = url.searchParams.has('name') ? url.searchParams.get('name') : '我';
        const ok = st?.startEnroll?.(named ?? '我', Date.now(), Number(url.searchParams.get('seconds') || 15));
        res.writeHead(ok ? 202 : 404).end(ok ? 'ok' : '板子不在线或没有声纹模型');
        return;
      }

      if (rel === '/xiaozhi/snapshot') {
        if (!isDeviceAuth(req, url) && !isAdmin(req, url)) { res.writeHead(401).end(); return; }
        const device = url.searchParams.get('device') || [...xiaozhiLinks.keys()][0];
        if (req.method === 'POST') {
          const link = xiaozhiLinks.get(device);
          if (!link) { res.writeHead(404).end('板子不在线'); return; }
          link.requestSnapshot();
          res.writeHead(202).end('ok');
          return;
        }
        const snap = status.devices.get(device)?.snapshot;
        if (!snap) { res.writeHead(404).end('还没有截屏'); return; }
        res.writeHead(200, { 'content-type': 'image/jpeg', 'x-snapshot-at': snap.at });
        res.end(snap.jpeg);
        return;
      }

      // ---------- 手机网页口述 ----------
      if (req.method === 'GET' && rel === '/talk') {
        res.writeHead(301, { location: `${BASE}/talk/${url.search}` }).end();
        return;
      }
      if (req.method === 'GET' && rel === '/talk/sessions') {
        if (!isTalkAuth(req, url)) { res.writeHead(401).end(); return; }
        const list = dictation.sessions({ days: Math.min(7, Number(url.searchParams.get('days')) || 2), session: url.searchParams.get('session') || '' });
        sendJson(res, 200, { sessions: list });
        return;
      }
      if (req.method === 'GET' && rel.startsWith('/talk/')) {
        const talkName = rel.slice('/talk/'.length);
        const talkFile = Object.hasOwn(TALK_FILES, talkName) && TALK_FILES[talkName];
        if (talkFile) { servePublic(res, talkFile[0], talkFile[1]); return; }
      }

      // ---------- 标准 MCP 接口（供 Claude Code / Cursor / Antigravity / Dify / OpenClaw 接入） ----------
      if (rel === '/mcp' || rel === '/mcp/') {
        const mcpCors = {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'Content-Type, Authorization, Mcp-Session-Id',
        };
        if (req.method === 'OPTIONS') {
          res.writeHead(204, mcpCors).end();
          return;
        }
        if (!isAdmin(req, url)) { sendJson(res, 401, { error: '未授权，请携带管理密码（Authorization: Bearer <密码>）' }, mcpCors); return; }
        if (req.method === 'GET') {
          sendJson(res, 200, { name: 'voicelog', version: '3.0.0', transport: 'streamable-http', tools: agentTools.MCP_TOOLS.map((t) => t.name) }, mcpCors);
          return;
        }
        if (req.method === 'POST') {
          const body = await readBodyJson(req);
          const reply = await agentTools.handleMcpRpc(body);
          if (reply === null) { res.writeHead(202, mcpCors).end(); return; }
          sendJson(res, 200, reply, mcpCors);
          return;
        }
        res.writeHead(405, mcpCors).end();
        return;
      }

      // ---------- 健康检查 ----------
      if (req.method === 'GET' && rel === '/health') {
        const today = beijingDate(Date.now());
        sendJson(res, 200, {
          ok: true,
          today,
          asrProvider: cfg().asr.provider,
          storageBackend: cfg().storage.backend,
          sentencesToday: daylog.count(today),
          devices: devicesSnapshot(),
        });
        return;
      }

      // ---------- 管理后台 REST API ----------
      if (rel === '/api/bootstrap' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, basePath: BASE, requireAuth: cfg().auth.requireAdminAuth, authed: isAdmin(req, url) });
        return;
      }

      if (rel.startsWith('/api/')) {
        if (!isAdmin(req, url)) { sendJson(res, 401, { error: '管理口令无效，请重新输入' }); return; }

        if (rel === '/api/status' && req.method === 'GET') {
          const c = cfg();
          const today = beijingDate(Date.now());
          const { publicBase, publicWs } = resolvePublicUrls(req, c);
          const talkSuffix = c.auth.requireAdminAuth ? `?k=${encodeURIComponent(c.auth.talkToken)}` : '';
          const lan = detectLanAddresses().map((x) => ({
            ...x,
            consoleUrl: `http://${x.address}:${c.server.port}${BASE}/`,
            otaUrl: `http://${x.address}:${c.server.port}${BASE}/xiaozhi/ota/`,
            talkUrl: `http://${x.address}:${c.server.port}${BASE}/talk/${talkSuffix}`,
          }));
          sendJson(res, 200, {
            today,
            uptimeSec: Math.round((Date.now() - status.started) / 1000),
            requireAuth: c.auth.requireAdminAuth,
            asrProvider: c.asr.provider,
            asrConfigured: c.asr.provider === 'mock' ? false : (c.asr.provider === 'dashscope' ? Boolean(c.asr.dashscopeApiKey) : Boolean(c.asr.openaiBaseUrl)),
            llmEnabled: c.llm.enabled,
            llmConfigured: Boolean(configStore.effectiveLlmKey() || /^https?:\/\/(127\.0\.0\.1|localhost)/i.test(c.llm.baseUrl)),
            storageBackend: c.storage.backend,
            urls: {
              publicBase,
              publicWs,
              otaUrl: `${publicBase}/xiaozhi/ota/`,
              mcpUrl: `${publicBase}/mcp`,
              talkUrl: `${publicBase}/talk/${talkSuffix}`,
              lan,
            },
            todayStats: {
              sentences: daylog.count(today),
              ...dayStats.summary(today),
            },
            models: modelsSnapshot(),
            devices: devicesSnapshot(),
            pendingDevices: [...pendingDevices.values()],
            whitelist: c.devices.whitelist,
            allowAllDevices: c.devices.allowAll,
            voiceprintCount: Object.keys(voiceprints).length,
          });
          return;
        }

        if (rel === '/api/config' && req.method === 'GET') {
          sendJson(res, 200, { config: configStore.toPublicView(), filePath: configStore.filePath });
          return;
        }

        if (rel === '/api/config' && req.method === 'PUT') {
          const patch = await readBodyJson(req);
          configStore.update(patch);
          sendJson(res, 200, { ok: true, config: configStore.toPublicView() });
          return;
        }

        if (rel === '/api/test/asr' && req.method === 'POST') {
          const body = await readBodyJson(req);
          const merged = { ...cfg().asr, ...(body || {}) };
          if (merged.dashscopeApiKey?.includes('…') || merged.dashscopeApiKey === '••••••••') merged.dashscopeApiKey = cfg().asr.dashscopeApiKey;
          if (merged.openaiApiKey?.includes('…') || merged.openaiApiKey === '••••••••') merged.openaiApiKey = cfg().asr.openaiApiKey;
          try {
            const result = await testAsr(merged);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 400, { ok: false, message: err.message });
          }
          return;
        }

        if (rel === '/api/test/llm' && req.method === 'POST') {
          const body = await readBodyJson(req);
          const merged = { ...cfg().llm, ...(body || {}) };
          if (merged.apiKey === '__CLEAR__') {
            merged.apiKey = merged.baseUrl?.includes('dashscope.aliyuncs.com') ? (cfg().asr.dashscopeApiKey || '') : '';
          } else if (!merged.apiKey || merged.apiKey.includes('…') || merged.apiKey === '••••••••') {
            merged.apiKey = configStore.effectiveLlmKey();
          }
          try {
            const result = await testLlm(merged);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 400, { ok: false, message: err.message });
          }
          return;
        }

        if (rel === '/api/test/storage' && req.method === 'POST') {
          const body = await readBodyJson(req);
          const merged = { ...cfg().storage, ...(body || {}) };
          if (merged.cosSecretId?.includes('…') || merged.cosSecretId === '••••••••') merged.cosSecretId = cfg().storage.cosSecretId;
          if (merged.cosSecretKey?.includes('…') || merged.cosSecretKey === '••••••••') merged.cosSecretKey = cfg().storage.cosSecretKey;
          try {
            const result = await testStorage(merged);
            sendJson(res, 200, result);
          } catch (err) {
            sendJson(res, 400, { ok: false, message: err.message });
          }
          return;
        }

        if (rel === '/api/test/webhook' && req.method === 'POST') {
          const body = await readBodyJson(req);
          const merged = { ...cfg().agent, ...(body || {}) };
          if (merged.webhookSecret?.includes('…') || merged.webhookSecret === '••••••••') merged.webhookSecret = cfg().agent.webhookSecret;
          if (!merged.webhookUrl) { sendJson(res, 400, { ok: false, message: '请先填写 Webhook 回调地址' }); return; }
          try {
            const r = await agentTools.fireWebhook('ping', { message: '来自随身录音（VoiceLog）的测试推送' }, merged);
            sendJson(res, 200, { ok: true, latencyMs: r.latencyMs, message: `推送成功（HTTP ${r.status}），耗时 ${r.latencyMs} ms` });
          } catch (err) {
            sendJson(res, 400, { ok: false, message: `推送失败：${err.message}` });
          }
          return;
        }

        if (rel === '/api/v1/latest' && req.method === 'GET') {
          const limit = Number(url.searchParams.get('limit')) || 10;
          sendJson(res, 200, await agentTools.getLatestBundle({ limit }));
          return;
        }

        if (rel === '/api/v1/search' && req.method === 'GET') {
          const query = url.searchParams.get('q') || '';
          const days = Number(url.searchParams.get('days')) || 7;
          const hits = await agentTools.searchText({ query, days });
          sendJson(res, 200, { query, hits });
          return;
        }

        if (rel === '/api/hotwords' && req.method === 'GET') {
          const text = readHotwordsText();
          sendJson(res, 200, { text, words: parseHotwords(text), vocabularyId: cfg().asr.vocabularyId || '' });
          return;
        }

        if (rel === '/api/hotwords' && req.method === 'PUT') {
          const body = await readBodyJson(req);
          const text = String(body.text || '');
          fs.writeFileSync(cfg().paths.hotwordsFile, text, 'utf8');
          sendJson(res, 200, { ok: true, words: parseHotwords(text), vocabularyId: cfg().asr.vocabularyId || '' });
          return;
        }

        if (rel === '/api/hotwords/sync' && req.method === 'POST') {
          const body = await readBodyJson(req);
          if (typeof body.text === 'string') fs.writeFileSync(cfg().paths.hotwordsFile, body.text, 'utf8');
          const words = parseHotwords(readHotwordsText());
          try {
            const r = await syncDashscopeHotwords(words);
            sendJson(res, 200, { ok: true, ...r, message: `已同步 ${r.count} 个热词到百炼（${r.vocabularyId}）` });
          } catch (err) {
            sendJson(res, 400, { ok: false, message: err.message });
          }
          return;
        }

        if (rel === '/api/days' && req.method === 'GET') {
          await daylog.flushAll();
          await dayStats.flushAll();
          const pref = prefixOf();
          const items = await storage.list(pref);
          const days = [];
          for (const o of items) {
            const tail = o.key.slice(pref.length);
            if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(tail)) continue;
            days.push({ date: tail.slice(0, 10), size: o.size, modified: o.modified });
          }
          days.sort((a, b) => (a.date < b.date ? 1 : -1));
          sendJson(res, 200, { days });
          return;
        }

        const dayMatch = rel.match(/^\/api\/days\/(\d{4}-\d{2}-\d{2})$/);
        if (dayMatch && req.method === 'GET') {
          const date = dayMatch[1];
          await daylog.flushAll();
          await dayStats.flushAll();
          const pref = prefixOf();
          const [rawLines, rawConvs, rawStats] = await Promise.all([
            storage.getText(`${pref}${date}.jsonl`),
            storage.getText(`${pref}${date}.convs.jsonl`),
            storage.getText(`${pref}${date}.stats.jsonl`),
          ]);
          const lines = rawLines ? parseJsonl(rawLines) : daylog.lines(date);
          const report = buildDayReport({ date, lines, convs: parseJsonl(rawConvs), stats: parseJsonl(rawStats) });
          sendJson(res, 200, report);
          return;
        }

        if (rel === '/api/dictation' && req.method === 'GET') {
          await dictation.flushAll();
          const days = Math.min(14, Math.max(1, Number(url.searchParams.get('days')) || 7));
          const pref = prefixOf();
          const lines = [];
          for (let i = days - 1; i >= 0; i -= 1) {
            const d = beijingDate(Date.now() - i * 86400000);
            const raw = await storage.getText(`${pref}dictation/${d}.jsonl`);
            if (raw) lines.push(...parseJsonl(raw));
          }
          sendJson(res, 200, { sessions: groupSessions(lines) });
          return;
        }

        if (rel === '/api/devices/approve' && req.method === 'POST') {
          const body = await readBodyJson(req);
          const mac = String(body.mac || '').trim().toLowerCase();
          if (!mac) { sendJson(res, 400, { error: '请填写设备 MAC 地址' }); return; }
          const nextList = [...new Set([...cfg().devices.whitelist, mac])];
          configStore.update({ devices: { whitelist: nextList } });
          pendingDevices.delete(mac);
          sendJson(res, 200, { ok: true, whitelist: cfg().devices.whitelist });
          return;
        }

        const delDev = rel.match(/^\/api\/devices\/([^/]+)$/);
        if (delDev && req.method === 'DELETE') {
          const mac = decodeURIComponent(delDev[1]).toLowerCase();
          const nextList = cfg().devices.whitelist.filter((m) => m !== mac);
          configStore.update({ devices: { whitelist: nextList } });
          sendJson(res, 200, { ok: true, whitelist: cfg().devices.whitelist });
          return;
        }

        if (rel === '/api/voiceprints' && req.method === 'GET') {
          const list = Object.entries(voiceprints).map(([id, p]) => ({ id, name: p.name || '', dim: p.v?.length || 0 }));
          sendJson(res, 200, { voiceprints: list, models: modelsSnapshot() });
          return;
        }

        const vpMatch = rel.match(/^\/api\/voiceprints\/([^/]+)$/);
        if (vpMatch && req.method === 'PATCH') {
          const id = decodeURIComponent(vpMatch[1]);
          if (!voiceprints[id]) { sendJson(res, 404, { error: '没有这条声纹记录' }); return; }
          const body = await readBodyJson(req);
          const newName = String(body.name || '').trim().slice(0, 20);
          await persistVoiceprints({ ...voiceprints, [id]: { ...voiceprints[id], name: newName } });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (vpMatch && req.method === 'DELETE') {
          const id = decodeURIComponent(vpMatch[1]);
          if (!voiceprints[id]) { sendJson(res, 404, { error: '没有这条声纹记录' }); return; }
          const next = { ...voiceprints };
          delete next[id];
          await persistVoiceprints(next, { allowEmpty: true });
          sendJson(res, 200, { ok: true });
          return;
        }

        if (rel === '/api/demo-seed' && req.method === 'POST') {
          const today = beijingDate(Date.now());
          const now = Date.now();
          const demoLines = [
            { startMs: now - 3600000, endMs: now - 3594000, text: '刚把 65 块钱的正辰小方屏刷好了，今天带出门实测一下随身录音。', device: 'demo-board', speaker: '我' },
            { startMs: now - 3592000, endMs: now - 3585000, text: '这个复古磁带界面挺酷的，它平时会一直耗电吗？', device: 'demo-board', speaker: '说话人2' },
            { startMs: now - 3583000, endMs: now - 3574000, text: '不会，用电池一分钟自动熄屏，安静的时候也不往云端送，转完文字原声直接删掉。', device: 'demo-board', speaker: '我' },
          ];
          for (const l of demoLines) { daylog.add(l); convs.add(l); }
          dayStats.add('demo-board', now - 3600000, 42 * 60000);
          dayStats.addAsr('demo-board', now - 3600000, 12 * 60000);
          await daylog.flushAll();
          await convs.closeAll();
          await dayStats.flushAll();
          sendJson(res, 200, { ok: true, date: today });
          return;
        }

        sendJson(res, 404, { error: '接口不存在' });
        return;
      }

      // ---------- 静态管理后台页面 ----------
      if (req.method === 'GET') {
        const clean = rel.replace(/^\/+/, '');
        if (Object.hasOwn(STATIC_CONSOLE, clean)) {
          const [file, mime] = STATIC_CONSOLE[clean];
          servePublic(res, file, mime);
          return;
        }
      }

      res.writeHead(404).end('Not Found');
    } catch (err) {
      log.error(`[http] ${req.method} ${req.url} 出错：${err.message}`);
      if (!res.headersSent) sendJson(res, 500, { error: err.message });
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const rel = BASE ? (url.pathname.startsWith(BASE + '/') ? url.pathname.slice(BASE.length) : null) : url.pathname;
    if (!rel) {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (rel === '/talk/ws') {
      if (!isTalkAuth(req, url)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
        dictation.attach(ws);
      });
      return;
    }
    const isXiaozhi = rel === '/xiaozhi/ws' || rel === '/xiaozhi/ws/';
    if ((rel !== '/stream' && !isXiaozhi) || !isDeviceAuth(req, url)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    const device = isXiaozhi
      ? deviceName(req.headers['user-agent'], req.headers['device-id'])
      : (url.searchParams.get('device') || 'device').replace(/[^\w-]/g, '').slice(0, 32) || 'device';
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
      if (isXiaozhi) xiaozhiSession(ws, req, device);
      else legacySession(ws, device);
    });
  });

  const pingTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) { ws.killedByPing = true; ws.terminate(); continue; }
      ws.isAlive = false;
      ws.ping();
    }
  }, 30000);
  pingTimer.unref();
  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => { ws.isAlive = true; });
  });

  if (printStore.count()) logPrints('读回声纹');
  else {
    try {
      const t = await storage.getText(`${prefixOf()}voiceprints.json`);
      const imported = loadPrints(t ? JSON.parse(t) : {});
      if (Object.keys(imported).length) {
        printStore.writeAll(imported);
        voiceprints = imported;
      }
    } catch (err) {
      log.error(`[spk] 读声纹备份失败：${err.message}`);
    }
    logPrints('读回声纹');
  }

  async function close() {
    clearInterval(convTimer);
    clearInterval(pingTimer);
    server.close();
    server.closeAllConnections?.();
    for (const ws of wss.clients) ws.close();
    await Promise.race([convs.closeAll(), new Promise((r) => setTimeout(r, 3000))]);
    await daylog.flushAll();
    await dayStats.flushAll();
    await dictation.flushAll();
  }

  return { server, wss, configStore, storage, close };
}

// 直接运行 `node src/server.mjs` 时启动服务
const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const app = await createVoiceLogServer();
  const c = app.configStore.get();
  app.server.listen(c.server.port, c.server.host, () => {
    const base = c.server.basePath;
    const localUrl = c.auth.requireAdminAuth
      ? `http://127.0.0.1:${c.server.port}${base}/?token=${encodeURIComponent(c.auth.adminToken)}`
      : `http://127.0.0.1:${c.server.port}${base}/`;
    const talkUrl = c.auth.requireAdminAuth
      ? `http://127.0.0.1:${c.server.port}${base}/talk/?k=${encodeURIComponent(c.auth.talkToken)}`
      : `http://127.0.0.1:${c.server.port}${base}/talk/`;
    const lan = detectLanAddresses();
    console.log('');
    console.log('============================================================');
    console.log('  随身录音（VoiceLog）已启动！');
    console.log('============================================================');
    console.log(`  👉 浏览器打开这里配置和使用：${localUrl}`);
    console.log(`  🎤 独立全屏口述页：${talkUrl}`);
    console.log(`  🤖 AI Agent (MCP) 接入地址：http://127.0.0.1:${c.server.port}${base}/mcp`);
    if (lan.length) {
      console.log(`  📟 ESP32 配网 OTA 地址：http://${lan[0].address}:${c.server.port}${base}/xiaozhi/ota/`);
    }
    console.log(`  🎙️ 当前语音模式：${c.asr.provider === 'mock' ? '演示模式（打开网页填 1 个 API Key 即可真实识别）' : c.asr.provider}`);
    console.log(`  💾 文字存放位置：${c.storage.backend === 'local' ? c.storage.localDir : `腾讯云 COS (${c.storage.cosBucket})`}`);
    console.log('============================================================');
    console.log('');
  });

  const shutdown = async () => {
    console.log('\n[voicelog] 正在保存内存中的数据并退出…');
    await app.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
