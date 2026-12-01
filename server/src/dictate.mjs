import { openAsr as realOpenAsr } from './asr.mjs';
import { beijingDate, beijingIso, createDayFile } from './daylog.mjs';

/**
 * 手机 / 电脑网页口述：点一下开始说话，点一下结束自动复制全文。
 * 识别跟硬件同一套（实时热读取当前语音配置），单独存在 <prefix>dictation/<日期>.jsonl，
 * 每行一句 {start, end, text, session}，不混进硬件记的日常对话。声音只在内存里过。
 */
export function createDictation({ cos, prefix, flushMs = 10000, asrOpts, getAsrOpts, openAsr = realOpenAsr, onSessionDone = null, log = console }) {
  const file = createDayFile({ cos, prefix: `${prefix}dictation/`, suffix: '.jsonl', flushMs, log });
  /** 正在录的段（有连接连着、还没说结束）：页面上标「正在说」 */
  const live = new Map(); // session -> 连着的连接数
  const goLive = (sid) => live.set(sid, (live.get(sid) || 0) + 1);
  const leave = (sid) => {
    const n = (live.get(sid) || 0) - 1;
    if (n > 0) live.set(sid, n);
    else live.delete(sid);
  };

  function attach(ws) {
    let session = '';
    let isLive = false;
    let asr = null;
    let audioBytes = 0;
    const send = (obj) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
    };

    const open = () => {
      const base = Date.now();
      const sid = session;
      const curOpts = typeof getAsrOpts === 'function' ? getAsrOpts() : (asrOpts || {});
      const task = openAsr({ ...curOpts, sampleRate: 16000 }, {
        onSentence: ({ text, begin, end }) => {
          const line = { start: beijingIso(base + begin), end: beijingIso(base + end), text, session: sid };
          file.put(beijingDate(base + begin), line);
          send({ type: 'final', text, start: line.start, session: sid });
        },
        onPartial: (text) => send({ type: 'partial', text, session: sid }),
        onError: (detail) => {
          log.error(`[talk] ${sid} 识别出错：${detail}`);
          send({ type: 'error', detail });
        },
        onDone: () => {
          if (asr === task) asr = null;
          if (task.stopped) {
            send({ type: 'done', session: sid });
            if (onSessionDone) {
              const found = sessions({ days: 2, session: sid })[0];
              if (found?.text) onSessionDone(found);
            }
          }
        },
      });
      return task;
    };

    ws.on('message', (data, isBinary) => {
      if (!isBinary) {
        let msg;
        try { msg = JSON.parse(String(data)); } catch { return; }
        if (msg.type === 'start') {
          const next = String(msg.session || '').replace(/[^\w-]/g, '').slice(0, 40) || `s${Date.now()}`;
          if (asr && next !== session) { asr.finish(); asr = null; }
          if (isLive) leave(session);
          session = next;
          goLive(session);
          isLive = true;
        } else if (msg.type === 'stop') {
          if (isLive) leave(session);
          isLive = false;
          const task = asr;
          asr = null;
          if (task) {
            task.stopped = true;
            task.finish();
          } else send({ type: 'done', session });
        }
        return;
      }
      if (!session) return;
      const buf = Buffer.isBuffer(data) ? data : Buffer.concat(data);
      if (!buf.length) return;
      if (!asr) asr = open();
      asr.send(buf);
      audioBytes += buf.length;
    });

    ws.on('close', () => {
      if (isLive) leave(session);
      isLive = false;
      if (asr) asr.finish();
      asr = null;
      if (audioBytes) log.log(`[talk] ${session} 连接断开，这条连接送去识别 ${Math.round(audioBytes / 32000)} 秒`);
    });
  }

  /** 最近几天的口述，按段分好，新的在前。session 给了就只要那一段。 */
  function sessions({ days = 2, session = '' } = {}) {
    const lines = [];
    for (let i = days - 1; i >= 0; i -= 1) lines.push(...file.lines(beijingDate(Date.now() - i * 86400000)));
    const all = groupSessions(lines).map((s) => (live.has(s.session) ? { ...s, live: true } : s));
    return session ? all.filter((s) => s.session === session) : all;
  }

  return { attach, sessions, flushAll: file.flushAll };
}

/** 句子 → 一段一段（同一个 session 的拼起来），新的在前 */
export function groupSessions(lines) {
  const map = new Map();
  for (const l of lines) {
    if (!l?.session || !l.text) continue;
    const s = map.get(l.session) || { session: l.session, start: l.start, end: l.end, parts: [] };
    if (l.start < s.start) s.start = l.start;
    if (l.end > s.end) s.end = l.end;
    s.parts.push(l);
    map.set(l.session, s);
  }
  return [...map.values()]
    .map((s) => {
      s.parts.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
      return { session: s.session, start: s.start, end: s.end, text: s.parts.map((p) => p.text).join('') };
    })
    .sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
}
