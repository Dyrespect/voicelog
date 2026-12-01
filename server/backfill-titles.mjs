// 给某天还没有标题的对话补标题（自动读取 data/config.json，支持本地存储和腾讯云 COS）。
// 用法：node backfill-titles.mjs [2026-10-15]
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './src/config.mjs';
import { createTitler } from './src/convs.mjs';
import { beijingDate } from './src/daylog.mjs';
import { buildStoreFromConfig } from './src/storage.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const configStore = createConfigStore({ serverDir: SERVER_DIR });
const cfg = configStore.get();
const store = buildStoreFromConfig(cfg.storage);
const prefix = cfg.storage.prefix || 'voicelog/';
const date = process.argv[2] || beijingDate(Date.now());

const titler = createTitler({
  enabled: cfg.llm.enabled,
  baseUrl: cfg.llm.baseUrl,
  apiKey: configStore.effectiveLlmKey(),
  model: cfg.llm.model,
});

const parse = (t) => (t || '').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
const lines = parse(await store.getText(`${prefix}${date}.jsonl`));
const convKey = `${prefix}${date}.convs.jsonl`;
const convs = parse(await store.getText(convKey));

const groups = [];
for (const l of lines) {
  const g = groups[groups.length - 1];
  if (g && g.device === l.device && Date.parse(l.start) - Date.parse(g.end) <= 5 * 60000) {
    g.lines.push(l);
    if (l.end > g.end) g.end = l.end;
  } else groups.push({ device: l.device, start: l.start, end: l.end, lines: [l] });
}

let added = 0;
for (const g of groups) {
  if (convs.some((c) => c.device === g.device && c.start <= g.end && c.end >= g.start)) continue;
  const head = g.lines.filter((l) => Date.parse(l.start) < Date.parse(g.start) + 60000).map((l) => l.text).join('\n').slice(0, 800);
  let r = { title: '', summary: '' };
  try { r = await titler(head); } catch (err) { console.error(`起标题失败：${err.message}`); }
  const title = r.title || g.lines[0].text.replace(/[，。！？,.!?].*$/, '').slice(0, 12);
  convs.push({ id: g.start, start: g.start, end: g.end, title, summary: r.summary, sentences: g.lines.length, device: g.device });
  added += 1;
  console.log(`${g.start.slice(11, 16)}–${g.end.slice(11, 16)}  ${title}${r.summary ? ' — ' + r.summary : ''}`);
}
convs.sort((a, b) => (a.start < b.start ? -1 : 1));
if (added) await store.putText(convKey, convs.map((c) => JSON.stringify(c)).join('\n') + '\n');
console.log(`${date}：补了 ${added} 段，共 ${convs.length} 段`);
