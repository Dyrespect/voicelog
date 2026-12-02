(() => {
  const qs = new URLSearchParams(location.search);
  let token = qs.get('token') || qs.get('k') || '';
  if (token) {
    try { localStorage.setItem('voicelog.admin', token); } catch {}
    const clean = new URL(location.href);
    clean.searchParams.delete('token');
    clean.searchParams.delete('k');
    history.replaceState(null, '', clean.pathname + clean.search + clean.hash);
  } else {
    try { token = localStorage.getItem('voicelog.admin') || ''; } catch {}
  }

  const base = location.pathname.replace(/\/[^/]*$/, '');
  const apiBase = `${base}/api`;
  const $ = (id) => document.getElementById(id);

  let state = {
    requireAuth: false,
    provider: 'dashscope',
    status: null,
    config: null,
    days: [],
    currentDay: null,
    currentReport: null,
    logView: 'board',
    testedMic: false,
  };

  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, 2600);
  }

  function esc(s) {
    return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  function fmtDur(ms) {
    if (!ms) return '0 分钟';
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins} 分钟`;
    return `${(ms / 3600000).toFixed(1)} 小时`;
  }

  function copyText(text, label = '已复制') {
    if (!text) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => toast(label), () => toast('复制失败，请手动复制'));
    } else {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast(label);
    }
  }

  async function api(path, opts = {}) {
    const headers = { ...(opts.headers || {}) };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (opts.body && typeof opts.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.body);
    }
    const res = await fetch(`${apiBase}${path}`, { ...opts, headers, cache: 'no-store' });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      showAuth('访问密码不正确，请重新输入');
      throw new Error('unauthorized');
    }
    if (!res.ok) throw new Error(data.message || data.error || `HTTP ${res.status}`);
    return data;
  }

  function showAuth(msg = '') {
    $('appShell').hidden = true;
    $('authGate').hidden = false;
    const err = $('authError');
    if (msg) { err.textContent = msg; err.hidden = false; } else { err.hidden = true; }
  }

  function showApp() {
    $('authGate').hidden = true;
    $('appShell').hidden = false;
  }

  function switchTab(name) {
    document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    document.querySelectorAll('.panel').forEach((p) => { p.hidden = p.id !== `tab-${name}`; });
    if (name === 'logs') {
      loadDays();
      if (state.logView === 'dictation') loadDictation();
    }
  }

  function selectProviderUI(p) {
    state.provider = p;
    document.querySelectorAll('#providerSwitch .p-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.provider === p);
    });
    $('quickDashscope').hidden = p !== 'dashscope';
    $('quickOpenai').hidden = p !== 'openai_compat';
    $('quickMockTip').hidden = p !== 'mock';
    $('saveAndTestBtn').textContent = p === 'mock' ? '切到演示模式' : '保存并测一下通不通';
  }

  function updateStorageVisibility() {
    const b = $('storageBackend').value;
    $('storageLocalFields').hidden = b !== 'local';
    $('storageCosFields').hidden = b !== 'cos';
  }

  function renderStepper(st) {
    $('step1Badge').classList.toggle('done', Boolean(st.asrConfigured));
    $('step2Badge').classList.toggle('done', Boolean(state.testedMic));
    const hasDevice = (st.devices || []).length > 0;
    $('step3Badge').classList.toggle('done', hasDevice);
  }

  async function loadStatus() {
    const st = await api('/status');
    state.status = st;
    state.requireAuth = Boolean(st.requireAuth);
    $('logoutBtn').hidden = !state.requireAuth;

    const badge = $('modeBadge');
    if (st.asrConfigured) {
      const label = st.asrProvider === 'openai_compat' ? '兼容语音已就绪' : '百炼语音已就绪';
      badge.textContent = label;
      badge.className = 'pill ok';
    } else {
      badge.textContent = '演示模式 · 填 Key 即可用';
      badge.className = 'pill warn';
    }
    $('brandDot').classList.toggle('ok', st.asrConfigured);

    const talkUrl = st.urls?.talkUrl || `${base}/talk/`;
    $('openTalkBtn').href = talkUrl;
    $('openTalkStep2').href = talkUrl;
    $('openTalkInline').href = talkUrl;
    $('mcpUrlBox').textContent = st.urls?.mcpUrl || `${location.origin}${base}/mcp`;

    // 主推一个最适合填进 ESP32 的 OTA 地址（有公网填公网，否则优先局域网 IP）
    const primaryOta = st.urls?.publicBase && !st.urls.publicBase.includes('127.0.0.1') && !st.urls.publicBase.includes('localhost')
      ? st.urls.otaUrl
      : (st.urls?.lan?.[0]?.otaUrl || st.urls?.otaUrl || '');
    $('primaryOtaUrl').textContent = primaryOta;
    const extras = (st.urls?.lan || []).slice(1).map((x) => `${x.name}: ${x.otaUrl}`);
    if (extras.length) {
      $('extraOtaWrap').textContent = `其他网卡地址：${extras.join(' · ')}`;
      $('extraOtaWrap').hidden = false;
    } else {
      $('extraOtaWrap').hidden = true;
    }

    $('kpiRec').textContent = fmtDur(st.todayStats?.recordedMs || 0);
    $('kpiAsr').textContent = fmtDur(st.todayStats?.asrMs || 0);
    $('kpiCost').textContent = `¥ ${(st.todayStats?.estimatedYuan || 0).toFixed(2)}`;
    const onlineCount = (st.devices || []).filter((d) => d.online).length;
    $('kpiDev').textContent = `${onlineCount} 台 / ${st.voiceprintCount || 0} 人`;

    renderStepper(st);
    renderDevices(st);
    renderModelsBox(st.models);
  }

  function renderDevices(st) {
    const pending = st.pendingDevices || [];
    $('pendingBox').hidden = !pending.length;
    $('pendingList').innerHTML = pending.map((p) => `
      <div class="mac-chip">
        <span>${esc(p.mac)}</span>
        <span class="muted sm">${esc(p.board)}</span>
        <button type="button" class="btn primary sm" data-approve="${esc(p.mac)}">允许接入</button>
      </div>`).join('');
    $('pendingList').querySelectorAll('[data-approve]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api('/devices/approve', { method: 'POST', body: { mac: btn.dataset.approve } });
        toast(`已允许 ${btn.dataset.approve} 接入`);
        loadStatus();
      });
    });

    const wl = st.whitelist || [];
    $('whitelistBox').innerHTML = wl.length
      ? wl.map((mac) => `
        <div class="mac-chip">
          <span>${esc(mac)}</span>
          <button type="button" class="btn ghost sm danger" data-del-mac="${esc(mac)}">移除</button>
        </div>`).join('')
      : '<div class="muted sm">白名单为空</div>';
    $('whitelistBox').querySelectorAll('[data-del-mac]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        await api(`/devices/${encodeURIComponent(btn.dataset.delMac)}`, { method: 'DELETE' });
        toast('已移除');
        loadStatus();
      });
    });

    const devs = st.devices || [];
    $('deviceCards').innerHTML = devs.length
      ? devs.map((d) => `
        <div class="dev-card">
          <div class="dev-head">
            <strong>${esc(d.device)}</strong>
            <span class="pill ${d.online ? 'ok' : ''}">${d.online ? '已上线' : '已离线'}</span>
          </div>
          <div class="muted sm">已收 ${d.sentences} 句${d.status?.fw ? ` · 固件 ${esc(d.status.fw)}` : ''}${d.status?.battery != null ? ` · 电量 ${esc(d.status.battery)}%` : ''}</div>
          ${d.lastText ? `<div class="sm">刚才说：${esc(d.lastText)}</div>` : ''}
          <div class="row">
            <button type="button" class="btn ghost sm" data-snap="${esc(d.device)}" ${d.online ? '' : 'disabled'}>看一眼屏幕</button>
            <button type="button" class="btn ghost sm" data-enroll="${esc(d.device)}" ${d.online ? '' : 'disabled'}>录「我」声纹</button>
          </div>
        </div>`).join('')
      : '<div class="empty-inline">等待板子连上…（本机默认免白名单直连，板子填好上面的地址重启后会自动冒出来）</div>';

    $('deviceCards').querySelectorAll('[data-snap]').forEach((btn) => btn.addEventListener('click', () => takeSnapshot(btn.dataset.snap)));
    $('deviceCards').querySelectorAll('[data-enroll]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const headers = token ? { Authorization: `Bearer ${token}` } : {};
        const res = await fetch(`${base}/xiaozhi/enroll?device=${encodeURIComponent(btn.dataset.enroll)}&name=${encodeURIComponent('我')}`, { method: 'POST', headers });
        toast(res.ok ? '已通知板子开始 15 秒声纹录制，请对着板子说话' : '板子不在线或尚未下载声纹模型');
      });
    });
  }

  async function takeSnapshot(device) {
    toast('正在让板子截屏…');
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    const r = await fetch(`${base}/xiaozhi/snapshot?device=${encodeURIComponent(device)}`, { method: 'POST', headers });
    if (!r.ok) { toast('板子不在线'); return; }
    setTimeout(async () => {
      const imgRes = await fetch(`${base}/xiaozhi/snapshot?device=${encodeURIComponent(device)}`, { headers, cache: 'no-store' });
      if (!imgRes.ok) { toast('暂未收到板子截图'); return; }
      const blob = await imgRes.blob();
      $('snapTitle').textContent = `${device} 屏幕画面`;
      $('snapImg').src = URL.createObjectURL(blob);
      $('snapModal').hidden = false;
    }, 1400);
  }

  async function loadConfigAndExtras() {
    const [{ config }, hw, vp] = await Promise.all([api('/config'), api('/hotwords'), api('/voiceprints')]);
    state.config = config;

    // 首次未配置时在卡片 1 默认高亮「阿里百炼」，让用户一眼看到输入框；如已明确配过 openai_compat 则高亮它
    selectProviderUI(config.asr.provider === 'openai_compat' ? 'openai_compat' : (config.asr.provider === 'mock' ? 'dashscope' : config.asr.provider));
    $('dashscopeApiKey').value = config.asr.dashscopeApiKey || '';
    $('dashscopeModel').value = config.asr.dashscopeModel || 'paraformer-realtime-v2';
    $('languageHints').value = (config.asr.languageHints || ['zh']).join(',');
    $('openaiBaseUrl').value = config.asr.openaiBaseUrl || 'http://127.0.0.1:8000/v1';
    $('openaiApiKey').value = config.asr.openaiApiKey || '';
    $('openaiModel').value = config.asr.openaiModel || 'whisper-1';

    $('hotwordsText').value = hw.text || '';

    $('llmEnabled').checked = Boolean(config.llm.enabled);
    $('llmBaseUrl').value = config.llm.baseUrl || '';
    $('llmModel').value = config.llm.model || '';
    $('llmApiKey').value = config.llm.apiKey || '';

    $('vadMode').value = config.vad.mode || 'shadow';
    $('speakerThreshold').value = config.vad.speakerThreshold ?? 0.6;

    $('storageBackend').value = config.storage.backend || 'local';
    $('storageLocalDir').value = config.storage.localDir || './data/logs';
    $('cosSecretId').value = config.storage.cosSecretId || '';
    $('cosSecretKey').value = config.storage.cosSecretKey || '';
    $('cosBucket').value = config.storage.cosBucket || '';
    $('cosRegion').value = config.storage.cosRegion || 'ap-guangzhou';
    updateStorageVisibility();

    $('publicBase').value = config.server.publicBase || '';
    $('requireAdminAuth').checked = Boolean(config.auth.requireAdminAuth);
    $('allowAllDevices').checked = Boolean(config.devices.allowAll);
    $('adminToken').value = '';

    $('webhookUrl').value = config.agent?.webhookUrl || '';
    $('webhookSecret').value = config.agent?.webhookSecret || '';
    $('pushOnDictation').checked = config.agent?.pushOnDictation !== false;
    $('pushOnConversation').checked = config.agent?.pushOnConversation !== false;

    renderVoiceprints(vp.voiceprints || []);
    renderModelsBox(vp.models);
  }

  function renderVoiceprints(list) {
    const box = $('vpList');
    if (!list.length) {
      box.innerHTML = '<div class="muted sm">还没有登记声纹。双击 ESP32 的 BOOT 键说 15 秒即可自动登记。</div>';
      return;
    }
    box.innerHTML = list.map((vp) => `
      <div class="vp-row">
        <div>
          <strong>${esc(vp.id)}</strong>
          ${vp.name && vp.name !== vp.id ? `<span class="pill ok">${esc(vp.name)}</span>` : ''}
        </div>
        <div class="row">
          <button type="button" class="btn ghost sm" data-rename-vp="${esc(vp.id)}" data-cur="${esc(vp.name)}">改名</button>
          <button type="button" class="btn ghost sm danger" data-del-vp="${esc(vp.id)}">删除</button>
        </div>
      </div>`).join('');
    box.querySelectorAll('[data-rename-vp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const next = prompt(`修改「${btn.dataset.renameVp}」的姓名：`, btn.dataset.cur || '');
        if (next === null) return;
        await api(`/voiceprints/${encodeURIComponent(btn.dataset.renameVp)}`, { method: 'PATCH', body: { name: next } });
        toast('已改名');
        loadConfigAndExtras();
      });
    });
    box.querySelectorAll('[data-del-vp]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        if (!confirm(`确定删除声纹「${btn.dataset.delVp}」？`)) return;
        await api(`/voiceprints/${encodeURIComponent(btn.dataset.delVp)}`, { method: 'DELETE' });
        toast('已删除');
        loadConfigAndExtras();
        loadStatus();
      });
    });
  }

  function renderModelsBox(models) {
    if (!models) return;
    const rows = [
      { title: '人声静音过滤（silero_vad.onnx）', info: models.vad },
      { title: '中文声纹认人（campplus_zh.onnx）', info: models.speaker },
      { title: '多人插话切分（segmentation.onnx）', info: models.segmentation },
    ];
    $('modelGrid').innerHTML = rows.map((r) => `
      <div class="model-row">
        <span>${esc(r.title)}</span>
        <span class="pill ${r.info?.loaded ? 'ok' : ''}">${r.info?.loaded ? '已就绪' : r.info?.installed ? '已下载待重启' : '未下载（可选）'}</span>
      </div>`).join('');
  }

  // ---------- 第 2 步：首页内嵌实时试说（复用 talk-worklet.js 与 /talk/ws） ----------
  const mic = { mode: 'idle', session: '', finals: [], partial: '', ws: null, ctx: null, stream: null, node: null };

  function renderMic() {
    const btn = $('inlineRecBtn');
    const st = $('inlineMicStatus');
    const txt = $('inlineMicText');
    btn.classList.toggle('on', mic.mode === 'live');
    btn.classList.toggle('busy', mic.mode === 'starting' || mic.mode === 'stopping');
    if (mic.mode === 'starting') st.textContent = '正在打开麦克风…';
    else if (mic.mode === 'live') st.textContent = '正在听你说… 再点一下结束并复制';
    else if (mic.mode === 'stopping') st.textContent = '正在收尾最后一句…';
    else st.textContent = mic.finals.length ? '说完了（已自动复制到剪贴板）' : '点左边红钮，随便说句话试试';

    const joined = mic.finals.join('');
    if (!joined && !mic.partial) {
      txt.textContent = '说出来的字会实时出现在这里…';
      txt.classList.add('placeholder');
      $('inlineCopyBtn').hidden = true;
    } else {
      txt.classList.remove('placeholder');
      txt.textContent = joined;
      if (mic.partial) {
        const sp = document.createElement('span');
        sp.className = 'mic-par';
        sp.textContent = mic.partial;
        txt.appendChild(sp);
      }
      $('inlineCopyBtn').hidden = !joined;
    }
  }

  function stopMicAudio() {
    try { mic.stream?.getTracks().forEach((t) => t.stop()); } catch {}
    try { mic.ctx?.close(); } catch {}
    mic.stream = null; mic.ctx = null; mic.node = null;
    $('inlineRecBtn').style.setProperty('--lvl', 0);
  }

  async function startInlineMic() {
    mic.mode = 'starting';
    mic.finals = [];
    mic.partial = '';
    mic.session = 'try' + Date.now().toString(36);
    renderMic();
    const AC = window.AudioContext || window.webkitAudioContext;
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('非 localhost 必须通过 HTTPS 访问才能打开麦克风');
      mic.ctx = new AC();
      await mic.ctx.resume();
      mic.stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
      await mic.ctx.audioWorklet.addModule(`${base}/talk/worklet.js`);
      const src = mic.ctx.createMediaStreamSource(mic.stream);
      mic.node = new AudioWorkletNode(mic.ctx, 'pcm16k');
      const silent = mic.ctx.createGain();
      silent.gain.value = 0;
      src.connect(mic.node);
      mic.node.connect(silent);
      silent.connect(mic.ctx.destination);
    } catch (err) {
      stopMicAudio();
      mic.mode = 'idle';
      renderMic();
      toast(err?.name === 'NotAllowedError' ? '请允许浏览器使用麦克风权限' : (err?.message || '打不开麦克风'));
      return;
    }

    const wsProto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    const talkTok = state.config?.auth?.talkToken || token || '';
    const ws = new WebSocket(`${wsProto}${location.host}${base}/talk/ws?token=${encodeURIComponent(talkTok)}`);
    ws.binaryType = 'arraybuffer';
    mic.ws = ws;
    const queue = [];

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'start', session: mic.session }));
      while (queue.length) ws.send(queue.shift());
    };
    ws.onmessage = (e) => {
      let m;
      try { m = JSON.parse(e.data); } catch { return; }
      if (m.type === 'partial') { mic.partial = m.text; renderMic(); }
      else if (m.type === 'final') {
        mic.finals.push(m.text);
        mic.partial = '';
        state.testedMic = true;
        if (state.status) renderStepper(state.status);
        renderMic();
      } else if (m.type === 'error') {
        toast(m.detail || '语音识别出错');
      } else if (m.type === 'done') {
        mic.mode = 'idle';
        try { ws.close(); } catch {}
        mic.ws = null;
        const full = mic.finals.join('');
        if (full) copyText(full, '已识别并自动复制！');
        renderMic();
      }
    };
    ws.onclose = () => {
      if (mic.mode === 'stopping') {
        mic.mode = 'idle';
        renderMic();
      }
    };

    mic.node.port.onmessage = (e) => {
      const { pcm, peak } = e.data;
      $('inlineRecBtn').style.setProperty('--lvl', Math.min(1, peak * 3).toFixed(2));
      if (ws.readyState === 1) ws.send(pcm);
      else if (ws.readyState === 0) queue.push(pcm);
    };
    mic.mode = 'live';
    renderMic();
  }

  function stopInlineMic() {
    if (mic.mode !== 'live') return;
    mic.mode = 'stopping';
    renderMic();
    try { mic.node?.port.postMessage('flush'); } catch {}
    setTimeout(() => {
      stopMicAudio();
      if (mic.ws && mic.ws.readyState === 1) mic.ws.send(JSON.stringify({ type: 'stop' }));
      else { mic.mode = 'idle'; renderMic(); }
    }, 180);
  }

  $('inlineRecBtn').addEventListener('click', () => {
    if (mic.mode === 'live') stopInlineMic();
    else if (mic.mode === 'idle') startInlineMic();
  });
  $('inlineCopyBtn').addEventListener('click', () => copyText(mic.finals.join('')));

  // ---------- Tab 2：记录 ----------
  async function loadDays() {
    const { days } = await api('/days');
    state.days = days || [];
    const list = $('dayList');
    if (!state.days.length) {
      list.innerHTML = '<div class="empty">暂无记录</div>';
      $('dayTitle').textContent = '还没有记录';
      $('dayMeta').textContent = '';
      $('copyMdBtn').hidden = true;
      $('downloadMdBtn').hidden = true;
      $('dayBody').innerHTML = '<div class="empty">连上板子说话后会自动按对话整理在这里，也可以点上方「写入示例看看效果」。</div>';
      return;
    }
    const target = state.currentDay && state.days.some((d) => d.date === state.currentDay) ? state.currentDay : state.days[0].date;
    list.innerHTML = state.days.map((d) => `
      <button type="button" class="day-btn ${d.date === target ? 'active' : ''}" data-date="${esc(d.date)}">
        <span>${esc(d.date)}</span>
        <span class="muted sm">${(d.size / 1024).toFixed(1)} KB</span>
      </button>`).join('');
    list.querySelectorAll('.day-btn').forEach((btn) => btn.addEventListener('click', () => loadDayDetail(btn.dataset.date)));
    await loadDayDetail(target);
  }

  async function loadDayDetail(date) {
    state.currentDay = date;
    document.querySelectorAll('.day-btn').forEach((b) => b.classList.toggle('active', b.dataset.date === date));
    const rep = await api(`/days/${encodeURIComponent(date)}`);
    state.currentReport = rep;
    $('dayTitle').textContent = `${rep.date} 随身记录`;
    const metaBits = [`${rep.sentenceCount} 句`];
    if (rep.stats?.recordedMs) metaBits.push(`录了 ${fmtDur(rep.stats.recordedMs)}`);
    if (rep.stats?.asrMs) metaBits.push(`识别 ${fmtDur(rep.stats.asrMs)}（约 ¥${rep.stats.estimatedYuan.toFixed(2)}）`);
    $('dayMeta').textContent = metaBits.join(' · ');
    $('copyMdBtn').hidden = !rep.sentenceCount;
    $('downloadMdBtn').hidden = !rep.sentenceCount;
    $('dayBody').innerHTML = rep.segments?.length
      ? rep.segments.map((seg) => `
        <div class="conv-block">
          <div class="conv-head">
            <span class="conv-time">${esc(seg.start.slice(11, 16))}–${esc(seg.end.slice(11, 16))}</span>
            <span class="conv-title">${esc(seg.title)}</span>
          </div>
          ${seg.summary ? `<div class="conv-summary">${esc(seg.summary)}</div>` : ''}
          <div class="utt-list">
            ${seg.lines.map((l) => {
              const who = l.speaker ? (l.name && l.name !== l.speaker ? `${l.speaker}·${l.name}` : l.speaker) : '';
              return `<div class="utt">
                <div class="utt-time">${esc((l.start || '').slice(11, 19))}</div>
                <div>${who ? `<span class="spk-tag ${l.speaker === '我' ? 'me' : ''}">${esc(who)}</span>` : ''}${esc(l.text)}</div>
              </div>`;
            }).join('')}
          </div>
        </div>`).join('')
      : '<div class="empty">这一天没有句子。</div>';
  }

  async function loadDictation() {
    const { sessions } = await api('/dictation?days=7');
    const box = $('dictationBody');
    if (!sessions?.length) {
      box.innerHTML = '<div class="empty">最近 7 天暂无口述记录。</div>';
      return;
    }
    box.innerHTML = sessions.map((s, idx) => `
      <div class="dict-item">
        <div class="muted sm">${esc(s.start.slice(0, 16).replace('T', ' '))} · ${s.text.length} 字</div>
        <div class="dict-text">${esc(s.text)}</div>
        <button type="button" class="btn ghost sm" data-copy-dict="${idx}">复制这段</button>
      </div>`).join('');
    box.querySelectorAll('[data-copy-dict]').forEach((btn) => {
      btn.addEventListener('click', () => copyText(sessions[Number(btn.dataset.copyDict)].text));
    });
  }

  // ---------- 交互事件 ----------
  $('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    token = $('authInput').value.trim();
    if (!token) return;
    try {
      await api('/status');
      try { localStorage.setItem('voicelog.admin', token); } catch {}
      showApp();
      await initApp();
    } catch {}
  });

  $('logoutBtn').addEventListener('click', () => {
    token = '';
    try { localStorage.removeItem('voicelog.admin'); } catch {}
    showAuth();
  });

  document.querySelectorAll('.tab').forEach((btn) => btn.addEventListener('click', () => switchTab(btn.dataset.tab)));

  document.querySelectorAll('#providerSwitch .p-btn').forEach((btn) => {
    btn.addEventListener('click', () => selectProviderUI(btn.dataset.provider));
  });
  $('useMockLink').addEventListener('click', () => selectProviderUI('mock'));

  document.querySelectorAll('[data-asr-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.asrPreset;
      if (p === 'local_whisper') { $('openaiBaseUrl').value = 'http://127.0.0.1:8000/v1'; $('openaiModel').value = 'whisper-1'; }
      if (p === 'siliconflow') { $('openaiBaseUrl').value = 'https://api.siliconflow.cn/v1'; $('openaiModel').value = 'FunAudioLLM/SenseVoiceSmall'; }
      if (p === 'openai') { $('openaiBaseUrl').value = 'https://api.openai.com/v1'; $('openaiModel').value = 'whisper-1'; }
      toast('已填入预设');
    });
  });

  $('quickAsrForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('quickAsrOut');
    out.hidden = false;
    out.className = 'inline-result';
    out.textContent = '正在保存并检测连通性…';

    const patch = {
      asr: {
        provider: state.provider,
        dashscopeApiKey: $('dashscopeApiKey').value,
        openaiBaseUrl: $('openaiBaseUrl').value.trim(),
        openaiModel: $('openaiModel').value.trim() || 'whisper-1',
        openaiApiKey: $('openaiApiKey').value,
      },
    };
    try {
      await api('/config', { method: 'PUT', body: patch });
      const testRes = await api('/test/asr', { method: 'POST', body: patch.asr });
      out.className = 'inline-result ok';
      out.textContent = `✓ ${testRes.message}`;
      await Promise.all([loadStatus(), loadConfigAndExtras()]);
    } catch (err) {
      out.className = 'inline-result err';
      out.textContent = `✗ ${err.message}`;
      await loadStatus().catch(() => {});
    }
  });

  $('copyPrimaryOtaBtn').addEventListener('click', () => copyText($('primaryOtaUrl').textContent.trim(), '已复制 OTA 地址'));
  $('copyMcpUrlBtn').addEventListener('click', () => copyText($('mcpUrlBox').textContent.trim(), '已复制 MCP 地址'));
  $('copyMcpJsonBtn').addEventListener('click', () => {
    const url = $('mcpUrlBox').textContent.trim();
    const snippet = JSON.stringify({
      mcpServers: {
        voicelog: {
          url,
          ...(state.requireAuth ? { headers: { Authorization: 'Bearer 你的访问密码' } } : {}),
        },
      },
    }, null, 2);
    copyText(snippet, '已复制 MCP JSON 配置');
  });

  function secretInputVal(id, hasKey) {
    const raw = $(id).value;
    if (!raw.trim() && state.config?._has?.[hasKey]) return '__CLEAR__';
    return raw;
  }

  $('webhookForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const out = $('testWebhookOut');
    try {
      await api('/config', {
        method: 'PUT',
        body: {
          agent: {
            webhookUrl: $('webhookUrl').value.trim(),
            webhookSecret: secretInputVal('webhookSecret', 'agent.webhookSecret'),
            pushOnDictation: $('pushOnDictation').checked,
            pushOnConversation: $('pushOnConversation').checked,
          },
        },
      });
      out.hidden = false;
      out.className = 'inline-result ok';
      out.textContent = '✓ 推送设置已保存';
      await loadConfigAndExtras();
    } catch (err) {
      out.hidden = false;
      out.className = 'inline-result err';
      out.textContent = `✗ ${err.message}`;
    }
  });

  $('testWebhookBtn').addEventListener('click', async () => {
    const out = $('testWebhookOut');
    out.hidden = false;
    out.className = 'inline-result';
    out.textContent = '正在发送测试推送…';
    try {
      const r = await api('/test/webhook', {
        method: 'POST',
        body: { webhookUrl: $('webhookUrl').value.trim(), webhookSecret: $('webhookSecret').value },
      });
      out.className = 'inline-result ok';
      out.textContent = `✓ ${r.message}`;
    } catch (err) {
      out.className = 'inline-result err';
      out.textContent = `✗ ${err.message}`;
    }
  });

  document.querySelectorAll('[data-llm-preset]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.llmPreset;
      $('llmEnabled').checked = true;
      if (p === 'dashscope') { $('llmBaseUrl').value = 'https://dashscope.aliyuncs.com/compatible-mode/v1'; $('llmModel').value = 'qwen-flash'; }
      if (p === 'deepseek') { $('llmBaseUrl').value = 'https://api.deepseek.com/v1'; $('llmModel').value = 'deepseek-chat'; }
      if (p === 'ollama') { $('llmBaseUrl').value = 'http://127.0.0.1:11434/v1'; $('llmModel').value = 'qwen2.5:7b'; }
      toast('已填入模型预设');
    });
  });

  $('storageBackend').addEventListener('change', updateStorageVisibility);

  function showBox(id, ok, msg) {
    const el = $(id);
    el.className = 'test-out ' + (ok ? 'ok' : 'err');
    el.textContent = (ok ? '✓ ' : '✗ ') + msg;
    el.hidden = false;
  }

  $('saveHotwordsBtn').addEventListener('click', async () => {
    try {
      const r = await api('/hotwords', { method: 'PUT', body: { text: $('hotwordsText').value } });
      showBox('hotwordsOut', true, `已保存 ${r.words.length} 个热词`);
    } catch (err) { showBox('hotwordsOut', false, err.message); }
  });
  $('syncHotwordsBtn').addEventListener('click', async () => {
    showBox('hotwordsOut', true, '正在同步热词到百炼…');
    try {
      const r = await api('/hotwords/sync', { method: 'POST', body: { text: $('hotwordsText').value } });
      showBox('hotwordsOut', true, r.message);
    } catch (err) { showBox('hotwordsOut', false, err.message); }
  });

  $('testLlmBtn').addEventListener('click', async () => {
    showBox('testLlmOut', true, '正在测试对话模型…');
    try {
      const r = await api('/test/llm', {
        method: 'POST',
        body: { enabled: $('llmEnabled').checked, baseUrl: $('llmBaseUrl').value.trim(), model: $('llmModel').value.trim(), apiKey: secretInputVal('llmApiKey', 'llm.apiKey') },
      });
      showBox('testLlmOut', true, r.message);
    } catch (err) { showBox('testLlmOut', false, err.message); }
  });

  $('testStorageBtn').addEventListener('click', async () => {
    showBox('testStorageOut', true, '正在测试读写…');
    try {
      const r = await api('/test/storage', {
        method: 'POST',
        body: {
          backend: $('storageBackend').value,
          localDir: $('storageLocalDir').value.trim(),
          cosSecretId: $('cosSecretId').value,
          cosSecretKey: $('cosSecretKey').value,
          cosBucket: $('cosBucket').value.trim(),
          cosRegion: $('cosRegion').value.trim(),
        },
      });
      showBox('testStorageOut', true, r.message);
    } catch (err) { showBox('testStorageOut', false, err.message); }
  });

  $('addMacBtn').addEventListener('click', async () => {
    const mac = $('newMacInput').value.trim();
    if (!mac) return;
    await api('/devices/approve', { method: 'POST', body: { mac } });
    $('newMacInput').value = '';
    toast('已加入白名单');
    loadStatus();
  });

  $('advancedForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const newPwd = $('adminToken').value.trim();
    const patch = {
      asr: {
        dashscopeModel: $('dashscopeModel').value.trim() || 'paraformer-realtime-v2',
        languageHints: $('languageHints').value.trim() || 'zh',
      },
      llm: {
        enabled: $('llmEnabled').checked,
        baseUrl: $('llmBaseUrl').value.trim(),
        model: $('llmModel').value.trim(),
        apiKey: secretInputVal('llmApiKey', 'llm.apiKey'),
      },
      vad: {
        mode: $('vadMode').value,
        speakerThreshold: Number($('speakerThreshold').value) || 0.6,
      },
      storage: {
        backend: $('storageBackend').value,
        localDir: $('storageLocalDir').value.trim(),
        cosSecretId: $('cosSecretId').value,
        cosSecretKey: $('cosSecretKey').value,
        cosBucket: $('cosBucket').value.trim(),
        cosRegion: $('cosRegion').value.trim() || 'ap-guangzhou',
      },
      server: { publicBase: $('publicBase').value.trim() },
      auth: {
        requireAdminAuth: $('requireAdminAuth').checked,
        ...(newPwd ? { adminToken: newPwd } : {}),
      },
      devices: { allowAll: $('allowAllDevices').checked },
    };
    try {
      await api('/config', { method: 'PUT', body: patch });
      if (newPwd) {
        token = newPwd;
        try { localStorage.setItem('voicelog.admin', token); } catch {}
      }
      toast('进阶设置已保存并立即生效');
      await Promise.all([loadStatus(), loadConfigAndExtras()]);
    } catch (err) {
      toast(`保存失败：${err.message}`);
    }
  });

  document.querySelectorAll('[data-logview]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.logView = btn.dataset.logview;
      document.querySelectorAll('[data-logview]').forEach((b) => b.classList.toggle('active', b === btn));
      $('boardLogsWrap').hidden = state.logView !== 'board';
      $('dictationLogsWrap').hidden = state.logView !== 'dictation';
      if (state.logView === 'dictation') loadDictation();
    });
  });

  $('refreshLogsBtn').addEventListener('click', async () => {
    await Promise.all([loadStatus(), state.logView === 'board' ? loadDays() : loadDictation()]);
    toast('已刷新');
  });
  $('seedDemoBtn').addEventListener('click', async () => {
    await api('/demo-seed', { method: 'POST' });
    toast('已写入示例对话');
    await Promise.all([loadStatus(), loadDays()]);
  });
  $('copyMdBtn').addEventListener('click', () => copyText(state.currentReport?.markdown || '', '已复制 Markdown'));
  $('downloadMdBtn').addEventListener('click', () => {
    if (!state.currentReport) return;
    const blob = new Blob([state.currentReport.markdown], { type: 'text/markdown;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${state.currentReport.date}-voicelog.md`;
    a.click();
  });

  $('refreshDevBtn').addEventListener('click', () => loadStatus().then(() => toast('已刷新')));
  $('refreshVpBtn').addEventListener('click', () => loadConfigAndExtras().then(() => toast('已刷新')));
  $('closeSnapBtn').addEventListener('click', () => { $('snapModal').hidden = true; });
  $('snapModal').addEventListener('click', (e) => { if (e.target === $('snapModal')) $('snapModal').hidden = true; });

  async function initApp() {
    await Promise.all([loadStatus(), loadConfigAndExtras()]);
    renderMic();
    const initTab = new URLSearchParams(location.search).get('tab');
    if (initTab === 'logs') switchTab('logs');
  }

  async function boot() {
    try {
      const res = await fetch(`${apiBase}/bootstrap`, {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        cache: 'no-store',
      });
      const info = await res.json();
      state.requireAuth = Boolean(info.requireAuth);
      if (info.requireAuth && !info.authed) {
        showAuth();
        return;
      }
      await initApp();
      showApp();
    } catch {
      showAuth('连接本地服务失败，请确认服务正在运行');
    }
  }
  boot();
})();
