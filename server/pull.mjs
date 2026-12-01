// 从本地目录（默认）或腾讯云 COS 拉取某天的转写，打印到屏幕或导出 Markdown。
// 用法：node pull.mjs [今天|昨天|2026-10-15] [--json] [--save 目录] [--list] [--titles]
//       node pull.mjs 口述 [今天|昨天|日期|最新]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './src/config.mjs';
import { beijingDate, buildDayReport } from './src/daylog.mjs';
import { groupSessions } from './src/dictate.mjs';
import { buildStoreFromConfig } from './src/storage.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};

const cfg = createConfigStore({ serverDir: SERVER_DIR }).get();
const store = buildStoreFromConfig(cfg.storage);
const prefix = cfg.storage.prefix || 'voicelog/';

const parse = (text) => (text || '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const hm = (iso) => String(iso || '').slice(11, 16);

async function main() {
  if (flag('list')) {
    for (const o of await store.list(prefix)) {
      const tail = o.key.slice(prefix.length);
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(tail)) continue;
      console.log(`${tail.replace('.jsonl', '')}  ${(o.size / 1024).toFixed(1)} KB`);
    }
    return;
  }

  if (flag('titles')) {
    for (const o of await store.list(prefix)) {
      if (!o.key.endsWith('.convs.jsonl')) continue;
      const date = o.key.slice(prefix.length, prefix.length + 10);
      for (const c of parse(await store.getText(o.key))) {
        console.log(`${date} ${hm(c.start)}–${hm(c.end)}  ${c.title}${c.summary ? ' — ' + c.summary : ''}`);
      }
    }
    return;
  }

  const positional = args.filter((a) => !a.startsWith('--') && a !== value('save'));
  if (positional[0] === '口述' || positional[0] === 'talk') {
    const w = positional[1] || '今天';
    const day = w === '最新' || w === '今天' || w === 'today'
      ? beijingDate(Date.now())
      : w === '昨天' || w === 'yesterday'
        ? beijingDate(Date.now() - 86400000)
        : w;
    let sessions = groupSessions(parse(await store.getText(`${prefix}dictation/${day}.jsonl`)));
    if (!sessions.length && w === '最新') {
      sessions = groupSessions(parse(await store.getText(`${prefix}dictation/${beijingDate(Date.now() - 86400000)}.jsonl`)));
    }
    if (!sessions.length) { console.error(`${day} 没有口述`); process.exitCode = 1; return; }
    if (w === '最新') sessions = sessions.slice(0, 1);
    process.stdout.write(sessions.map((s) => `## ${s.start.slice(0, 10)} ${hm(s.start)}–${hm(s.end)}（${s.text.length} 字）\n\n${s.text}\n`).join('\n'));
    return;
  }

  const which = positional[0] || '今天';
  const date = which === '今天' || which === 'today'
    ? beijingDate(Date.now())
    : which === '昨天' || which === 'yesterday'
      ? beijingDate(Date.now() - 86400000)
      : which;

  const text = await store.getText(`${prefix}${date}.jsonl`);
  if (!text) {
    console.error(`${date} 没有记录`);
    process.exitCode = 1;
    return;
  }
  if (flag('json')) {
    process.stdout.write(text);
    return;
  }

  const report = buildDayReport({
    date,
    lines: parse(text),
    convs: parse(await store.getText(`${prefix}${date}.convs.jsonl`)),
    stats: parse(await store.getText(`${prefix}${date}.stats.jsonl`)),
  });

  const saveDir = value('save');
  if (saveDir) {
    fs.mkdirSync(saveDir, { recursive: true });
    const out = path.join(saveDir, `${date}.md`);
    fs.writeFileSync(out, report.markdown);
    console.log(`存到 ${out}（${report.sentenceCount} 句）`);
  } else {
    process.stdout.write(report.markdown);
  }
}

await main();
