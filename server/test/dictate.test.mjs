// 手机网页口述（dictate.mjs）：假的识别、假的 COS，走真的 WebSocket（不花钱）
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import { createDictation, groupSessions } from '../src/dictate.mjs';

/** 假识别：收到多少秒声音，结束时就出一句「<第几个任务>:<秒数>秒」 */
function fakeAsr() {
  let tasks = 0;
  const openAsr = (_opts, h) => {
    tasks += 1;
    const id = tasks;
    let bytes = 0;
    let finishing = false;
    return {
      send(buf) {
        if (finishing) return;
        bytes += buf.length;
        h.onPartial?.(`任务${id}说到${(bytes / 32000).toFixed(1)}秒`);
      },
      finish() {
        if (finishing) return;
        finishing = true;
        setTimeout(() => {
          h.onSentence({ text: `任务${id}:${Math.round(bytes / 32000)}秒。`, begin: 0, end: (bytes / 32000) * 1000, words: [] });
          h.onDone();
        }, 30);
      },
    };
  };
  return { openAsr, count: () => tasks };
}

function fakeCos() {
  const files = new Map();
  return {
    files,
    async getText(key) { return files.get(key) ?? null; },
    async putText(key, text) { files.set(key, text); },
  };
}

async function setup() {
  const asr = fakeAsr();
  const cos = fakeCos();
  const d = createDictation({ cos, prefix: 'voicelog/', flushMs: 20, asrOpts: {}, openAsr: asr.openAsr, log: { log() {}, error() {} } });
  const server = http.createServer();
  const wss = new WebSocketServer({ server });
  wss.on('connection', (ws) => d.attach(ws));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${server.address().port}`;
  const close = () => new Promise((r) => { wss.close(); server.close(r); });
  return { d, cos, asr, url, close };
}

function client(url) {
  const ws = new WebSocket(url);
  const msgs = [];
  ws.on('message', (m) => msgs.push(JSON.parse(String(m))));
  const opened = new Promise((r) => ws.on('open', r));
  const waitFor = (pred, ms = 2000) => new Promise((resolve, reject) => {
    const t0 = Date.now();
    const loop = () => {
      const hit = msgs.find(pred);
      if (hit) return resolve(hit);
      if (Date.now() - t0 > ms) return reject(new Error(`等不到消息，已收到 ${JSON.stringify(msgs)}`));
      setTimeout(loop, 10);
    };
    loop();
  });
  return { ws, msgs, opened, waitFor };
}

const second = () => Buffer.alloc(32000); // 1 秒 16kHz 16 位

test('开始 → 说 → 结束：回定稿和 done，按段存进 dictation/', async () => {
  const { d, cos, url, close } = await setup();
  const c = client(url);
  await c.opened;
  c.ws.send(JSON.stringify({ type: 'start', session: 'a1' }));
  for (let i = 0; i < 3; i += 1) c.ws.send(second());
  await c.waitFor((m) => m.type === 'partial');
  assert.equal(d.sessions({ session: 'a1' }).length, 0, '还没有定稿的句子');
  c.ws.send(JSON.stringify({ type: 'stop' }));
  const fin = await c.waitFor((m) => m.type === 'final');
  assert.equal(fin.text, '任务1:3秒。');
  await c.waitFor((m) => m.type === 'done' && m.session === 'a1');
  // done 一定在 final 后面
  assert.ok(c.msgs.findIndex((m) => m.type === 'final') < c.msgs.findIndex((m) => m.type === 'done'));
  const s = d.sessions({ session: 'a1' });
  assert.equal(s.length, 1);
  assert.equal(s[0].text, '任务1:3秒。');
  await new Promise((r) => setTimeout(r, 60));
  const key = [...cos.files.keys()].find((k) => k.startsWith('voicelog/dictation/'));
  assert.ok(key && key.endsWith('.jsonl'), `存在 ${[...cos.files.keys()]}`);
  assert.match(cos.files.get(key), /"session":"a1"/);
  c.ws.close();
  await close();
});

test('没点结束就断了（锁屏、没网）：已送到的照样识别完、记下来；重连同一段接着说', async () => {
  const { d, url, close } = await setup();
  const c1 = client(url);
  await c1.opened;
  c1.ws.send(JSON.stringify({ type: 'start', session: 'b2' }));
  c1.ws.send(second());
  c1.ws.send(second());
  await c1.waitFor((m) => m.type === 'partial' && m.text.includes('2.0'));
  c1.ws.terminate(); // 突然断
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(d.sessions({ session: 'b2' })[0]?.text, '任务1:2秒。');
  assert.equal(d.sessions({ session: 'b2' })[0]?.live, undefined, '断了就不算正在说');

  const c2 = client(url);
  await c2.opened;
  c2.ws.send(JSON.stringify({ type: 'start', session: 'b2' }));
  c2.ws.send(second());
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(d.sessions({ session: 'b2' })[0]?.live, true, '重连上了，正在说');
  c2.ws.send(JSON.stringify({ type: 'stop' }));
  await c2.waitFor((m) => m.type === 'done');
  const s = d.sessions({ session: 'b2' });
  assert.equal(s.length, 1, '还是同一段');
  assert.equal(s[0].text, '任务1:2秒。任务2:1秒。');
  c2.ws.close();
  await close();
});

test('一条连接里连说两段：上一段结束后新一段的声音不丢', async () => {
  const { d, url, close } = await setup();
  const c = client(url);
  await c.opened;
  c.ws.send(JSON.stringify({ type: 'start', session: 'c1' }));
  c.ws.send(second());
  c.ws.send(JSON.stringify({ type: 'stop' }));
  c.ws.send(JSON.stringify({ type: 'start', session: 'c2' }));
  c.ws.send(second());
  c.ws.send(second());
  c.ws.send(JSON.stringify({ type: 'stop' }));
  await c.waitFor((m) => m.type === 'done' && m.session === 'c1');
  await c.waitFor((m) => m.type === 'done' && m.session === 'c2');
  assert.equal(d.sessions({ session: 'c1' })[0].text, '任务1:1秒。');
  assert.equal(d.sessions({ session: 'c2' })[0].text, '任务2:2秒。');
  c.ws.close();
  await close();
});

test('结束时一句都没说：直接回 done', async () => {
  const { url, close } = await setup();
  const c = client(url);
  await c.opened;
  c.ws.send(JSON.stringify({ type: 'start', session: 'd1' }));
  c.ws.send(JSON.stringify({ type: 'stop' }));
  await c.waitFor((m) => m.type === 'done' && m.session === 'd1');
  c.ws.close();
  await close();
});

test('按段拼：同一段按时间接起来，新的段在前', () => {
  const out = groupSessions([
    { start: '2026-11-12T10:00:05+08:00', end: '2026-11-12T10:00:06+08:00', text: '后。', session: 'x' },
    { start: '2026-11-12T10:00:00+08:00', end: '2026-11-12T10:00:04+08:00', text: '先，', session: 'x' },
    { start: '2026-11-12T11:00:00+08:00', end: '2026-11-12T11:00:02+08:00', text: '新的。', session: 'y' },
    { start: '2026-11-12T11:00:00+08:00', end: '2026-11-12T11:00:02+08:00', text: '没有段的不算', session: '' },
  ]);
  assert.deepEqual(out.map((s) => s.session), ['y', 'x']);
  assert.equal(out[1].text, '先，后。');
  assert.equal(out[1].start, '2026-11-12T10:00:00+08:00');
  assert.equal(out[1].end, '2026-11-12T10:00:06+08:00');
});
