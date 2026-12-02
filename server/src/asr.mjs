import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';

/**
 * 多后端语音识别适配器：
 * 1. dashscope（默认推荐）：阿里百炼实时识别（paraformer-realtime-v2），低延迟边说边出字、带词级时间戳与热词表。
 * 2. openai_compat：任意兼容 OpenAI /v1/audio/transcriptions 的接口（本地 Faster-Whisper / Whisper.cpp / FunASR / SiliconFlow / Groq / OpenAI），
 *    纯本地跑也可零 API 费用。
 * 3. mock：演示模式，未填密钥时直接返回音频时长与提示，方便新手先跑通硬件与界面链路。
 */
const DASHSCOPE_WS_URL = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
const START_TIMEOUT_MS = 8000;
const FINISH_TIMEOUT_MS = 20000;

/** 把 16-bit 单声道 PCM 打包成标准 WAV（给 OpenAI 兼容接口上传） */
export function encodeWav(pcm, sampleRate = 16000) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16); // PCM chunk size
  header.writeUInt16LE(1, 20);  // PCM format
  header.writeUInt16LE(1, 22);  // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28); // byte rate
  header.writeUInt16LE(2, 32);  // block align
  header.writeUInt16LE(16, 34); // bits per sample
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function openDashscopeAsr(opts, handlers) {
  if (!opts.apiKey) {
    setImmediate(() => {
      handlers.onError('未配置阿里百炼 API Key（请到后台「语音与 API」填写）');
      handlers.onDone();
    });
    return { send() {}, finish() {} };
  }
  const taskId = randomUUID();
  const header = (action) => ({ action, task_id: taskId, streaming: 'duplex' });
  let upstream;
  try {
    upstream = new WebSocket(DASHSCOPE_WS_URL, { headers: { Authorization: `Bearer ${opts.apiKey}` } });
  } catch (err) {
    setImmediate(() => {
      handlers.onError(`百炼 API Key 格式有误（含非法字符）：${err.message}`);
      handlers.onDone();
    });
    return { send() {}, finish() {} };
  }
  const pending = [];
  let started = false;
  let finishing = false;
  let done = false;

  const startTimer = setTimeout(() => {
    if (started || done) return;
    handlers.onError(`${START_TIMEOUT_MS / 1000} 秒没连上百炼识别服务`);
    end();
  }, START_TIMEOUT_MS);

  const end = () => {
    if (done) return;
    done = true;
    clearTimeout(startTimer);
    handlers.onDone();
    try { upstream.close(); } catch { /* 已经关了 */ }
  };

  const sendFinish = () => upstream.send(JSON.stringify({ header: header('finish-task'), payload: { input: {} } }));

  upstream.on('open', () => {
    const hints = Array.isArray(opts.languageHints) && opts.languageHints.length ? opts.languageHints : ['zh'];
    upstream.send(JSON.stringify({
      header: header('run-task'),
      payload: {
        task_group: 'audio', task: 'asr', function: 'recognition', model: opts.model || 'paraformer-realtime-v2',
        parameters: {
          format: 'pcm', sample_rate: opts.sampleRate || 16000, language_hints: hints, disfluency_removal_enabled: true,
          ...(opts.vocabularyId ? { vocabulary_id: opts.vocabularyId } : {}),
        },
        input: {},
      },
    }));
  });

  upstream.on('message', (raw, isBinary) => {
    if (isBinary) return;
    let msg;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    const event = msg?.header?.event;
    if (event === 'task-started') {
      started = true;
      clearTimeout(startTimer);
      for (const chunk of pending.splice(0)) upstream.send(chunk);
      if (finishing) sendFinish();
    } else if (event === 'result-generated') {
      const s = msg.payload?.output?.sentence;
      if (!s || s.heartbeat) return;
      const text = String(s.text || '').trim();
      if (!s.sentence_end) {
        if (text && handlers.onPartial) handlers.onPartial(text);
        return;
      }
      const words = Array.isArray(s.words)
        ? s.words.map((w) => ({ begin: Number(w.begin_time) || 0, end: Number(w.end_time) || 0, text: `${w.text || ''}${w.punctuation || ''}` }))
        : [];
      if (text) handlers.onSentence({ text, begin: Number(s.begin_time) || 0, end: Number(s.end_time) || 0, words });
    } else if (event === 'task-finished') {
      end();
    } else if (event === 'task-failed') {
      handlers.onError(`${msg.header?.error_code || ''} ${msg.header?.error_message || '识别任务失败'}`.trim());
      end();
    }
  });

  upstream.on('unexpected-response', (_req, res) => {
    handlers.onError(`握手被拒 HTTP ${res.statusCode}（请检查 API Key 是否有效）`);
    end();
  });
  upstream.on('error', (err) => {
    if (done) return;
    handlers.onError(err.message);
    end();
  });
  upstream.on('close', end);

  return {
    send(pcm) {
      if (done || finishing) return;
      if (started) upstream.send(pcm);
      else pending.push(pcm);
    },
    finish() {
      if (done || finishing) return;
      finishing = true;
      if (started) sendFinish();
      setTimeout(end, FINISH_TIMEOUT_MS).unref();
    },
  };
}

function openOpenAiCompatAsr(opts, handlers) {
  const sampleRate = opts.sampleRate || 16000;
  const baseUrl = String(opts.baseUrl || '').replace(/\/+$/, '');
  const endpoint = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
  const chunks = [];
  let bytes = 0;
  let finished = false;
  let lastPartial = 0;

  return {
    send(pcm) {
      if (finished || !pcm?.length) return;
      chunks.push(Buffer.from(pcm));
      bytes += pcm.length;
      const now = Date.now();
      if (handlers.onPartial && now - lastPartial > 800) {
        lastPartial = now;
        handlers.onPartial(`正在收音（${(bytes / (sampleRate * 2)).toFixed(1)} 秒）…`);
      }
    },
    finish() {
      if (finished) return;
      finished = true;
      const durMs = Math.round((bytes / (sampleRate * 2)) * 1000);
      if (!baseUrl) {
        handlers.onError('未配置 OpenAI 兼容识别地址（Base URL）');
        handlers.onDone();
        return;
      }
      if (bytes < sampleRate * 2 * 0.2) {
        handlers.onDone();
        return;
      }
      const wav = encodeWav(Buffer.concat(chunks), sampleRate);
      const form = new FormData();
      form.append('file', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
      form.append('model', opts.model || 'whisper-1');
      if (opts.language) form.append('language', opts.language);
      const headers = {};
      if (opts.apiKey) headers.Authorization = `Bearer ${opts.apiKey}`;
      fetch(endpoint, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(30000) })
        .then(async (res) => {
          const raw = await res.text();
          if (!res.ok) throw new Error(`HTTP ${res.status} ${raw.slice(0, 200)}`);
          let text = '';
          try {
            const j = JSON.parse(raw);
            text = String(j.text || '').trim();
          } catch {
            text = raw.trim();
          }
          if (text) handlers.onSentence({ text, begin: 0, end: durMs, words: [] });
        })
        .catch((err) => handlers.onError(`兼容识别接口失败：${err.message}`))
        .finally(() => handlers.onDone());
    },
  };
}

function openMockAsr(opts, handlers) {
  const sampleRate = opts.sampleRate || 16000;
  let bytes = 0;
  let finished = false;
  let lastPartial = 0;
  return {
    send(pcm) {
      if (finished || !pcm?.length) return;
      bytes += pcm.length;
      const now = Date.now();
      if (handlers.onPartial && now - lastPartial > 400) {
        lastPartial = now;
        handlers.onPartial(`[演示模式] 已收到 ${(bytes / (sampleRate * 2)).toFixed(1)} 秒语音…`);
      }
    },
    finish() {
      if (finished) return;
      finished = true;
      const sec = bytes / (sampleRate * 2);
      setTimeout(() => {
        if (sec >= 0.2) {
          handlers.onSentence({
            text: `[演示模式] 已收到 ${sec.toFixed(1)} 秒语音。请在后台「语音与 API」配置百炼或本地 Whisper 接口以开启真实转写。`,
            begin: 0,
            end: Math.round(sec * 1000),
            words: [],
          });
        }
        handlers.onDone();
      }, 40);
    },
  };
}

/**
 * 统一入口：按 opts.provider 分发（默认兼容老调用：只传 apiKey 时自动走 dashscope）
 */
export function openAsr(opts, handlers) {
  const provider = opts.provider || 'dashscope';
  if (provider === 'mock') return openMockAsr(opts, handlers);
  if (provider === 'openai_compat') return openOpenAiCompatAsr(opts, handlers);
  return openDashscopeAsr(opts, handlers);
}

/** 从统一配置对象映射出 openAsr 参数 */
export function asrOptsFromConfig(asrCfg) {
  if (asrCfg.provider === 'mock') return { provider: 'mock' };
  if (asrCfg.provider === 'openai_compat') {
    return {
      provider: 'openai_compat',
      baseUrl: asrCfg.openaiBaseUrl,
      apiKey: asrCfg.openaiApiKey,
      model: asrCfg.openaiModel || 'whisper-1',
      language: asrCfg.openaiLanguage || 'zh',
    };
  }
  return {
    provider: 'dashscope',
    apiKey: asrCfg.dashscopeApiKey,
    model: asrCfg.dashscopeModel || 'paraformer-realtime-v2',
    vocabularyId: asrCfg.vocabularyId || '',
    languageHints: asrCfg.languageHints || ['zh'],
  };
}

/** 测试当前语音识别 API 连通性（零音频计费） */
export async function testAsr(asrCfg) {
  const t0 = Date.now();
  if (asrCfg.provider === 'mock') {
    return { ok: true, latencyMs: 0, message: '当前为演示模式（Mock），无需外部 API 即可体验流程' };
  }
  if (asrCfg.provider === 'openai_compat') {
    if (!asrCfg.openaiBaseUrl) throw new Error('请先填写 OpenAI 兼容接口地址（Base URL）');
    const baseUrl = asrCfg.openaiBaseUrl.replace(/\/+$/, '');
    const endpoint = baseUrl.endsWith('/audio/transcriptions') ? baseUrl : `${baseUrl}/audio/transcriptions`;
    const wav = encodeWav(Buffer.alloc(16000), 16000); // 0.5 秒静音测试包
    const form = new FormData();
    form.append('file', new Blob([wav], { type: 'audio/wav' }), 'ping.wav');
    form.append('model', asrCfg.openaiModel || 'whisper-1');
    const headers = {};
    if (asrCfg.openaiApiKey) headers.Authorization = `Bearer ${asrCfg.openaiApiKey}`;
    const res = await fetch(endpoint, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(15000) });
    const raw = await res.text();
    if (!res.ok) throw new Error(`HTTP ${res.status}：${raw.slice(0, 180)}`);
    const ms = Date.now() - t0;
    return { ok: true, latencyMs: ms, message: `兼容语音接口连通正常（${asrCfg.openaiModel}），耗时 ${ms} ms` };
  }
  // dashscope：握手并建立空任务后立即结束，验证 Key 和模型名有效
  if (!asrCfg.dashscopeApiKey) throw new Error('请先填写阿里百炼 API Key');
  return new Promise((resolve, reject) => {
    let errMsg = '';
    const task = openDashscopeAsr({
      apiKey: asrCfg.dashscopeApiKey,
      model: asrCfg.dashscopeModel || 'paraformer-realtime-v2',
      vocabularyId: asrCfg.vocabularyId || '',
      languageHints: asrCfg.languageHints || ['zh'],
      sampleRate: 16000,
    }, {
      onSentence() {},
      onError(detail) { errMsg = detail; },
      onDone() {
        if (errMsg) reject(new Error(errMsg));
        else {
          const ms = Date.now() - t0;
          resolve({ ok: true, latencyMs: ms, message: `阿里百炼实时识别连通正常（${asrCfg.dashscopeModel}），耗时 ${ms} ms` });
        }
      },
    });
    task.finish();
  });
}
