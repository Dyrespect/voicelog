// 开源版零配置免登录启动、公网密码锁、本地存储、多后端识别与 OTA 接入端到端测试
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createVoiceLogServer } from '../src/server.mjs';
import { encodeWav, openAsr } from '../src/asr.mjs';
import { createLocalStore, testStorage } from '../src/storage.mjs';

function makeTmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'voicelog-test-'));
}

test('本地文件存储：读写、列表、路径越界拦截与健康检查', async () => {
  const dir = makeTmpDir();
  const store = createLocalStore({ dir });
  assert.equal(await store.getText('voicelog/missing.jsonl'), null);
  await store.putText('voicelog/2026-12-01.jsonl', '{"text":"你好"}\n');
  assert.equal(await store.getText('voicelog/2026-12-01.jsonl'), '{"text":"你好"}\n');
  const list = await store.list('voicelog/');
  assert.equal(list.length, 1);
  assert.equal(list[0].key, 'voicelog/2026-12-01.jsonl');
  await assert.rejects(() => store.getText('../etc/passwd'), /非法存储路径/);
  const probe = await testStorage({ backend: 'local', localDir: dir, prefix: 'voicelog/' });
  assert.equal(probe.ok, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('OpenAI 兼容语音识别适配器：打包 WAV 上传并解析转写结果', async () => {
  let gotPath = '';
  let gotAuth = '';
  let gotBody = '';
  const stub = http.createServer((req, res) => {
    gotPath = req.url;
    gotAuth = req.headers.authorization || '';
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      gotBody = Buffer.concat(chunks).toString('latin1');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '本地兼容语音接口识别成功。' }));
    });
  });
  await new Promise((r) => stub.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${stub.address().port}/v1`;

  const sentences = [];
  let done = false;
  await new Promise((resolve, reject) => {
    const asr = openAsr({ provider: 'openai_compat', baseUrl, apiKey: 'test-key', model: 'whisper-1', sampleRate: 16000 }, {
      onSentence: (s) => sentences.push(s),
      onError: (e) => reject(new Error(e)),
      onDone: () => { done = true; resolve(); },
    });
    asr.send(Buffer.alloc(32000));
    asr.finish();
  });

  assert.equal(done, true);
  assert.equal(gotPath, '/v1/audio/transcriptions');
  assert.equal(gotAuth, 'Bearer test-key');
  assert.ok(gotBody.includes('RIFF') && gotBody.includes('WAVE'), '请求体包含标准 WAV 头');
  assert.equal(sentences[0]?.text, '本地兼容语音接口识别成功。');
  assert.equal(encodeWav(Buffer.alloc(100)).length, 144);
  await new Promise((r) => stub.close(r));
});

test('小白本机零门槛模式：免登录直进主页 + 局域网板子直连 + 切换公网密码锁与白名单', async () => {
  const tmp = makeTmpDir();
  const dataDir = path.join(tmp, 'data');
  const hotwordsFile = path.join(tmp, 'hotwords.txt');
  fs.writeFileSync(hotwordsFile, '# 测试词表\n随身录音\n');

  const app = await createVoiceLogServer({
    serverDir: tmp,
    env: {
      VOICELOG_DATA_DIR: dataDir,
      HOTWORDS_FILE: hotwordsFile,
      VAD_MODE: 'off',
    },
    log: { log() {}, error() {} },
  });
  await new Promise((r) => app.server.listen(0, '127.0.0.1', r));
  const port = app.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  try {
    // 1. 默认本机模式：免密码直接访问 /api/bootstrap 和 /api/status
    const boot = await (await fetch(`${base}/api/bootstrap`)).json();
    assert.equal(boot.requireAuth, false);
    assert.equal(boot.authed, true);

    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.ok((await home.text()).includes('三步配好'));

    const st = await (await fetch(`${base}/api/status`)).json();
    assert.equal(st.asrProvider, 'mock');
    assert.equal(st.storageBackend, 'local');
    assert.equal(st.allowAllDevices, true);

    // 2. 默认局域网免白名单：新板子直接 200 拿动态 WS 地址
    const mac = 'aa:bb:cc:dd:ee:ff';
    const otaDirect = await fetch(`${base}/xiaozhi/ota/`, {
      method: 'POST',
      headers: { 'Device-Id': mac, 'User-Agent': 'voicelog-zhengchen-1.54/2.9.9' },
    });
    assert.equal(otaDirect.status, 200);
    assert.equal((await otaDirect.json()).websocket.url, `ws://127.0.0.1:${port}/xiaozhi/ws`);

    // 3. 保存百炼 Key 且脱敏回传不覆盖原密钥
    const save1 = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asr: { provider: 'dashscope', dashscopeApiKey: 'sk-1234567890abcdef' } }),
    });
    assert.equal(save1.status, 200);
    const cfg1 = (await save1.json()).config;
    assert.ok(cfg1.asr.dashscopeApiKey.includes('…'));

    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ asr: { dashscopeApiKey: cfg1.asr.dashscopeApiKey } }),
    });
    assert.equal(app.configStore.get().asr.dashscopeApiKey, 'sk-1234567890abcdef');

    // 4. 开启公网密码保护 + 关闭自由接入（切白名单模式）
    await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        auth: { requireAdminAuth: true, adminToken: 'my-secret-pwd' },
        devices: { allowAll: false },
      }),
    });
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    const authHeader = { Authorization: 'Bearer my-secret-pwd' };
    assert.equal((await fetch(`${base}/api/status`, { headers: authHeader })).status, 200);

    // 白名单模式下未登记板子返回 403 并进待认领 → 一键放行 → 200
    const otaBlocked = await fetch(`${base}/xiaozhi/ota/`, {
      method: 'POST',
      headers: { 'Device-Id': mac, 'User-Agent': 'voicelog-zhengchen-1.54/2.9.9' },
    });
    assert.equal(otaBlocked.status, 403);
    await fetch(`${base}/api/devices/approve`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mac }),
    });
    const otaAllowed = await fetch(`${base}/xiaozhi/ota/`, {
      method: 'POST',
      headers: { 'Device-Id': mac, 'User-Agent': 'voicelog-zhengchen-1.54/2.9.9' },
    });
    assert.equal(otaAllowed.status, 200);

    // 5. 演示数据真实落盘并可读
    const seed = await fetch(`${base}/api/demo-seed`, { method: 'POST', headers: authHeader });
    assert.equal(seed.status, 200);
    const { date } = await seed.json();
    assert.ok(fs.existsSync(path.join(dataDir, 'logs', 'voicelog', `${date}.jsonl`)));
    const rep = await (await fetch(`${base}/api/days/${date}`, { headers: authHeader })).json();
    assert.equal(rep.sentenceCount, 3);

    // 6. 标准 MCP JSON-RPC 接口 + REST /api/v1/latest + /api/v1/search + Webhook 推送测试
    const mcpInit = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })).json();
    assert.equal(mcpInit.result.serverInfo.name, 'voicelog');

    const mcpList = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).json();
    assert.ok(mcpList.result.tools.some((t) => t.name === 'voicelog_get_latest_dictation'));

    const mcpCall = await (await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { ...authHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'voicelog_search', arguments: { query: '磁带' } } }),
    })).json();
    assert.ok(mcpCall.result.content[0].text.includes('复古磁带'));

    const latest = await (await fetch(`${base}/api/v1/latest`, { headers: authHeader })).json();
    assert.equal(latest.recentUtterances.length, 3);
    const searched = await (await fetch(`${base}/api/v1/search?q=${encodeURIComponent('随身录音')}`, { headers: authHeader })).json();
    assert.ok(searched.hits.length >= 1);

    // 启动本地接收桩验证 Webhook 推送与密钥头
    let gotHook = null;
    let gotSecret = '';
    const hookStub = http.createServer((req, res) => {
      gotSecret = req.headers['x-voicelog-secret'] || '';
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        gotHook = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200).end('ok');
      });
    });
    await new Promise((r) => hookStub.listen(0, '127.0.0.1', r));
    try {
      const hookRes = await fetch(`${base}/api/test/webhook`, {
        method: 'POST',
        headers: { ...authHeader, 'Content-Type': 'application/json' },
        body: JSON.stringify({ webhookUrl: `http://127.0.0.1:${hookStub.address().port}/hook`, webhookSecret: 'hook-sec-123' }),
      });
      assert.equal(hookRes.status, 200);
      assert.equal(gotHook?.event, 'ping');
      assert.equal(gotSecret, 'hook-sec-123');
    } finally {
      await new Promise((r) => hookStub.close(r));
    }
  } finally {
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
