/**
 * 按天存的 JSONL 文件（北京时间），默认写进本地目录，也可切换腾讯云 COS。
 * - 句子：<prefix><日期>.jsonl，每行一句 {"start","end","text","device"}，只追加。
 * - 对话：<prefix><日期>.convs.jsonl，每行一段对话，按 id 更新（见 convs.mjs）。
 * - 统计：<prefix><日期>.stats.jsonl，每台设备一行 {"device","recordedMs","asrMs","vadMs","vadMiss"}。
 */
const TZ_OFFSET_MS = 8 * 3600 * 1000;
const RETRY_MS = 15000;

export function beijingIso(ms) {
  return new Date(ms + TZ_OFFSET_MS).toISOString().replace('Z', '+08:00');
}

export function beijingDate(ms) {
  return beijingIso(ms).slice(0, 10);
}

/** idOf 给了就按 id 更新同一行，没给就只追加 */
export function createDayFile({ cos, prefix, suffix, idOf = null, flushMs = 10000, log = console }) {
  /** date -> { lines, loaded, dirty, timer } */
  const days = new Map();
  const keyOf = (date) => `${prefix}${date}${suffix}`;

  function load(date, d) {
    const p = cos.getText(keyOf(date)).then((text) => {
      const have = idOf ? new Set(d.lines.map(idOf)) : null;
      for (const line of (text || '').split('\n')) {
        if (!line.trim()) continue;
        try {
          const obj = JSON.parse(line);
          if (!have || !have.has(idOf(obj))) d.lines.push(obj);
        } catch { /* 坏行跳过 */ }
      }
      d.loaded = true;
      if (d.dirty) schedule(date, d);
    }, (err) => {
      log.error(`[day] 读 ${keyOf(date)} 失败，${RETRY_MS / 1000} 秒后再试：${err?.message || err}`);
      setTimeout(() => { d.loadPromise = load(date, d); }, RETRY_MS);
    });
    return p;
  }

  function day(date) {
    let d = days.get(date);
    if (!d) {
      d = { lines: [], loaded: false, dirty: false, timer: null, loadPromise: null };
      days.set(date, d);
      d.loadPromise = load(date, d);
    }
    return d;
  }

  function schedule(date, d) {
    if (!d.timer) d.timer = setTimeout(() => flush(date), flushMs);
  }

  async function flush(date) {
    const d = days.get(date);
    if (!d) return;
    clearTimeout(d.timer);
    d.timer = null;
    if (!d.loaded && d.loadPromise) await d.loadPromise;
    if (!d.dirty || !d.loaded) return;
    d.dirty = false;
    d.lines.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
    const body = d.lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
    try {
      await cos.putText(keyOf(date), body);
      if (date < beijingDate(Date.now() - 86400000) && !d.dirty) days.delete(date);
    } catch (err) {
      d.dirty = true;
      log.error(`[day] 写 ${keyOf(date)} 失败，稍后再写：${err?.message || err}`);
      schedule(date, d);
    }
  }

  return {
    put(date, line) {
      const d = day(date);
      const i = idOf ? d.lines.findIndex((l) => idOf(l) === idOf(line)) : -1;
      if (i >= 0) d.lines[i] = line;
      else d.lines.push(line);
      d.dirty = true;
      schedule(date, d);
    },
    async flushAll() {
      await Promise.all([...days.keys()].map(flush));
    },
    count(date) {
      return days.get(date)?.lines.length ?? 0;
    },
    lines(date) {
      return day(date).lines;
    },
  };
}

export function createDayStats({ cos, prefix, flushMs, log }) {
  const file = createDayFile({ cos, prefix, suffix: '.stats.jsonl', idOf: (l) => l.device, flushMs, log });
  const pending = new Map();
  const bump = (device, tsMs, field, durMs) => {
    const key = `${beijingDate(tsMs)}|${device}`;
    const p = pending.get(key) || { rec: 0, asr: 0, vad: 0, vadMiss: 0 };
    p[field] += durMs;
    pending.set(key, p);
  };
  const merge = () => {
    for (const [key, p] of pending) {
      const [date, device] = key.split('|');
      const row = file.lines(date).find((l) => l.device === device) || { device, recordedMs: 0 };
      file.put(date, {
        device,
        recordedMs: row.recordedMs + p.rec,
        asrMs: (row.asrMs || 0) + p.asr,
        vadMs: (row.vadMs || 0) + p.vad,
        vadMiss: (row.vadMiss || 0) + p.vadMiss,
      });
    }
    pending.clear();
  };
  const timer = setInterval(merge, 10000);
  timer.unref();
  return {
    add(device, tsMs, durMs) { bump(device, tsMs, 'rec', durMs); },
    addAsr(device, tsMs, durMs) { bump(device, tsMs, 'asr', durMs); },
    addVad(device, tsMs, durMs) { bump(device, tsMs, 'vad', durMs); },
    addVadMiss(device, tsMs) { bump(device, tsMs, 'vadMiss', 1); },
    recordedMs(date, device) {
      const row = file.lines(date).find((l) => l.device === device);
      return (row?.recordedMs || 0) + (pending.get(`${date}|${device}`)?.rec || 0);
    },
    summary(date) {
      merge();
      const rows = file.lines(date);
      const recMs = rows.reduce((a, r) => a + (r.recordedMs || 0), 0);
      const asrMs = rows.reduce((a, r) => a + (r.asrMs || 0), 0);
      const vadMs = rows.reduce((a, r) => a + (r.vadMs || 0), 0);
      const vadMiss = rows.reduce((a, r) => a + (r.vadMiss || 0), 0);
      return { recordedMs: recMs, asrMs, vadMs, vadMiss, estimatedYuan: Number(((asrMs / 1000) * 0.00024).toFixed(2)), rows };
    },
    async flushAll() {
      merge();
      await file.flushAll();
    },
  };
}

export function createDayLog({ cos, prefix, flushMs, log }) {
  const file = createDayFile({ cos, prefix, suffix: '.jsonl', flushMs, log });
  return {
    add({ startMs, endMs, text, device, speaker, name }) {
      const line = { start: beijingIso(startMs), end: beijingIso(endMs), text, device };
      if (speaker) line.speaker = speaker;
      if (name) line.name = name;
      file.put(beijingDate(startMs), line);
    },
    flushAll: file.flushAll,
    count: file.count,
    countFor(date, device) {
      return file.lines(date).filter((l) => l.device === device).length;
    },
    lines: file.lines,
  };
}

/** 把某一天的句子、对话标题和统计拼成结构化段落与 Markdown（Web 后台和 pull.mjs 共用） */
export function buildDayReport({ date, lines = [], convs = [], stats = [] }) {
  const hm = (iso) => String(iso || '').slice(11, 16);
  const sorted = [...lines].sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const groups = [];
  for (const l of sorted) {
    const g = groups[groups.length - 1];
    if (g && Date.parse(l.start) - Date.parse(g.end) <= 5 * 60000) {
      g.lines.push(l);
      if (l.end > g.end) g.end = l.end;
    } else {
      groups.push({ start: l.start, end: l.end, lines: [l] });
    }
  }
  const segments = groups.map((g) => {
    const c = convs.find((x) => x.start <= g.end && x.end >= g.start);
    return {
      start: g.start,
      end: g.end,
      title: c?.title || '未命名对话',
      summary: c?.summary || '',
      lines: g.lines,
    };
  });
  const recMs = stats.reduce((a, r) => a + (r.recordedMs || 0), 0);
  const asrMs = stats.reduce((a, r) => a + (r.asrMs || 0), 0);
  const vadMs = stats.reduce((a, r) => a + (r.vadMs || 0), 0);
  const vadMiss = stats.reduce((a, r) => a + (r.vadMiss || 0), 0);
  const estimatedYuan = Number(((asrMs / 1000) * 0.00024).toFixed(2));

  let md = `# ${date} 随身录音\n`;
  if (recMs) {
    md += `\n录了 ${(recMs / 3600000).toFixed(1)} 小时`;
    if (stats.some((r) => r.asrMs != null)) {
      md += `，送去识别 ${Math.round(asrMs / 60000)} 分钟（约 ${estimatedYuan.toFixed(2)} 元）`;
    }
    if (stats.some((r) => r.vadMs != null && r.vadMs > 0)) {
      md += `；人声门检出 ${Math.round(vadMs / 60000)} 分钟，漏句 ${vadMiss} 句`;
    }
    md += '\n';
  }
  for (const seg of segments) {
    md += `\n## ${hm(seg.start)}–${hm(seg.end)} ${seg.title}\n`;
    if (seg.summary) md += `${seg.summary}\n`;
    md += '\n' + seg.lines.map((l) => {
      const who = !l.speaker ? '' : (l.name && l.name !== l.speaker ? `${l.speaker}（${l.name}）：` : `${l.speaker}：`);
      return `${String(l.start || '').slice(11, 19)}  ${who}${l.text}`;
    }).join('\n') + '\n';
  }
  return {
    date,
    sentenceCount: sorted.length,
    stats: { recordedMs: recMs, asrMs, vadMs, vadMiss, estimatedYuan },
    segments,
    markdown: md,
  };
}
