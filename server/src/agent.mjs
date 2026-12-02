import { beijingDate, buildDayReport } from './daylog.mjs';
import { groupSessions } from './dictate.mjs';

/**
 * 面向 AI Agent（Claude Code / Cursor / Antigravity / Dify / OpenClaw / 自定义脚本）的开放接口层：
 * 1. 标准 MCP（Streamable HTTP JSON-RPC 2.0，POST /mcp），零额外依赖；
 * 2. 轻量全文检索与最新口述查询（供 MCP 与 REST /api/v1/* 共用）；
 * 3. 可选 Webhook 推送（口述完成、对话起标题后自动 POST 给下游 Agent 或机器人）。
 */

function parseJsonl(text) {
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* 跳过坏行 */ }
  }
  return out;
}

export function resolveDateWord(raw) {
  const s = String(raw || '今天').trim();
  if (!s || s === '今天' || s === 'today') return beijingDate(Date.now());
  if (s === '昨天' || s === 'yesterday') return beijingDate(Date.now() - 86400000);
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  return beijingDate(Date.now());
}

export function createAgentTools({ storage, prefixOf, daylog, convs, dayStats, dictation, getStatusSummary, getWebhookCfg, log = console }) {
  async function getDayData(dateWord) {
    const date = resolveDateWord(dateWord);
    await daylog.flushAll();
    await dayStats.flushAll();
    const pref = prefixOf();
    const [rawLines, rawConvs, rawStats] = await Promise.all([
      storage.getText(`${pref}${date}.jsonl`),
      storage.getText(`${pref}${date}.convs.jsonl`),
      storage.getText(`${pref}${date}.stats.jsonl`),
    ]);
    const lines = rawLines ? parseJsonl(rawLines) : daylog.lines(date);
    return buildDayReport({ date, lines, convs: parseJsonl(rawConvs), stats: parseJsonl(rawStats) });
  }

  async function listDays(limit = 30) {
    await daylog.flushAll();
    const pref = prefixOf();
    const items = await storage.list(pref);
    const days = [];
    for (const o of items) {
      const tail = o.key.slice(pref.length);
      if (!/^\d{4}-\d{2}-\d{2}\.jsonl$/.test(tail)) continue;
      days.push({ date: tail.slice(0, 10), size: o.size, modified: o.modified });
    }
    days.sort((a, b) => (a.date < b.date ? 1 : -1));
    return days.slice(0, Math.max(1, Math.min(90, Number(limit) || 30)));
  }

  async function getLatestDictations({ days = 3, limit = 5 } = {}) {
    await dictation.flushAll();
    const pref = prefixOf();
    const nDays = Math.max(1, Math.min(14, Number(days) || 3));
    const lines = [];
    for (let i = nDays - 1; i >= 0; i -= 1) {
      const d = beijingDate(Date.now() - i * 86400000);
      const raw = await storage.getText(`${pref}dictation/${d}.jsonl`);
      if (raw) lines.push(...parseJsonl(raw));
    }
    return groupSessions(lines).slice(0, Math.max(1, Math.min(20, Number(limit) || 5)));
  }

  async function searchText({ query, days = 7, limit = 30 }) {
    const q = String(query || '').trim();
    if (!q) return [];
    const lower = q.toLowerCase();
    await daylog.flushAll();
    await dictation.flushAll();
    const pref = prefixOf();
    const nDays = Math.max(1, Math.min(30, Number(days) || 7));
    const maxHits = Math.max(1, Math.min(100, Number(limit) || 30));
    const hits = [];

    for (let i = 0; i < nDays && hits.length < maxHits; i -= -1) {
      const d = beijingDate(Date.now() - i * 86400000);
      const [rawBoard, rawDict] = await Promise.all([
        storage.getText(`${pref}${d}.jsonl`),
        storage.getText(`${pref}dictation/${d}.jsonl`),
      ]);
      for (const l of parseJsonl(rawBoard)) {
        if (String(l.text || '').toLowerCase().includes(lower)) {
          hits.push({ source: 'board', date: d, start: l.start, speaker: l.name || l.speaker || '', text: l.text });
          if (hits.length >= maxHits) break;
        }
      }
      if (hits.length >= maxHits) break;
      for (const s of groupSessions(parseJsonl(rawDict))) {
        if (String(s.text || '').toLowerCase().includes(lower)) {
          hits.push({ source: 'dictation', date: d, start: s.start, speaker: '口述', text: s.text });
          if (hits.length >= maxHits) break;
        }
      }
    }
    return hits;
  }

  async function getLatestBundle({ limit = 10 } = {}) {
    const today = beijingDate(Date.now());
    const [dictations, dayReport] = await Promise.all([
      getLatestDictations({ days: 2, limit: 5 }),
      getDayData(today),
    ]);
    const recentLines = dayReport.segments.flatMap((s) => s.lines).slice(-Math.max(1, Math.min(50, Number(limit) || 10)));
    return {
      date: today,
      latestDictation: dictations[0] || null,
      recentDictations: dictations,
      recentUtterances: recentLines,
      segments: dayReport.segments.map(({ start, end, title, summary, lines }) => ({ start, end, title, summary, count: lines.length })),
    };
  }

  /** 向用户配置的 Webhook URL 异步推送事件（绝不阻塞录音与转写主链路） */
  async function fireWebhook(event, payload, overrideCfg = null) {
    const w = overrideCfg || (typeof getWebhookCfg === 'function' ? getWebhookCfg() : null);
    if (!w || !w.webhookUrl) return { skipped: true };
    if (!overrideCfg) {
      if (event === 'dictation.done' && w.pushOnDictation === false) return { skipped: true };
      if (event === 'conversation.titled' && w.pushOnConversation === false) return { skipped: true };
    }
    let parsedUrl;
    try {
      parsedUrl = new URL(w.webhookUrl);
    } catch {
      throw new Error('Webhook 地址格式无效');
    }
    if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
      throw new Error('Webhook 地址必须以 http:// 或 https:// 开头');
    }
    const t0 = Date.now();
    const headers = { 'Content-Type': 'application/json', 'User-Agent': 'VoiceLog-Webhook/3.0' };
    if (w.webhookSecret) headers['X-VoiceLog-Secret'] = w.webhookSecret;
    const res = await fetch(w.webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ event, timestamp: new Date().toISOString(), payload }),
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`.trim());
    return { ok: true, status: res.status, latencyMs: Date.now() - t0 };
  }

  function notifyWebhook(event, payload) {
    fireWebhook(event, payload).catch((err) => {
      log.error(`[webhook] 推送 ${event} 失败：${err.message}`);
    });
  }

  const MCP_TOOLS = [
    {
      name: 'voicelog_get_latest_dictation',
      description: '获取用户在手机或电脑「网页口述页」最新说完的文字（适合“把刚才我口述的内容整理/执行一下”）。',
      inputSchema: {
        type: 'object',
        properties: {
          days: { type: 'integer', description: '往前查几天，默认 3', default: 3 },
          limit: { type: 'integer', description: '返回最近几段，默认 3', default: 3 },
        },
      },
    },
    {
      name: 'voicelog_get_day',
      description: '获取某一天随身录音（ESP32 硬件）按对话分段整理的完整 Markdown 文字稿与时长统计。',
      inputSchema: {
        type: 'object',
        properties: {
          date: { type: 'string', description: '日期：支持「今天」「昨天」或 YYYY-MM-DD，默认今天', default: '今天' },
        },
      },
    },
    {
      name: 'voicelog_list_days',
      description: '列出已有随身录音记录的日期列表。',
      inputSchema: {
        type: 'object',
        properties: {
          limit: { type: 'integer', description: '最多返回天数，默认 14', default: 14 },
        },
      },
    },
    {
      name: 'voicelog_search',
      description: '按关键词搜索最近若干天的随身录音和网页口述原文。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '要搜索的关键词' },
          days: { type: 'integer', description: '搜索最近几天，默认 7', default: 7 },
        },
        required: ['query'],
      },
    },
    {
      name: 'voicelog_status',
      description: '查看随身录音服务状态、在线 ESP32 硬件与今日录音统计。',
      inputSchema: { type: 'object', properties: {} },
    },
  ];

  async function handleMcpRpc(body) {
    const id = body?.id ?? null;
    const method = body?.method;
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

    if (!method) return fail(-32600, 'Invalid JSON-RPC request');
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (method === 'ping') return ok({});
    if (method === 'initialize') {
      return ok({
        protocolVersion: '2025-03-26',
        capabilities: { tools: {} },
        serverInfo: { name: 'voicelog', version: '3.0.0' },
        instructions: '这是用户的随身录音（VoiceLog）服务。优先用 voicelog_get_latest_dictation 读取用户刚口述的交代，用 voicelog_get_day 或 voicelog_search 查硬件录音记录。',
      });
    }
    if (method === 'tools/list') {
      return ok({ tools: MCP_TOOLS });
    }
    if (method === 'tools/call') {
      const name = body?.params?.name;
      const args = body?.params?.arguments || {};
      try {
        let text = '';
        if (name === 'voicelog_get_latest_dictation') {
          const list = await getLatestDictations({ days: args.days ?? 3, limit: args.limit ?? 3 });
          text = list.length
            ? list.map((s) => `## ${s.start.slice(0, 16).replace('T', ' ')}（${s.text.length} 字）\n${s.text}`).join('\n\n')
            : '最近没有网页口述记录。';
        } else if (name === 'voicelog_get_day') {
          const rep = await getDayData(args.date || '今天');
          text = rep.sentenceCount ? rep.markdown : `${rep.date} 没有随身录音记录。`;
        } else if (name === 'voicelog_list_days') {
          const days = await listDays(args.limit ?? 14);
          text = days.length
            ? days.map((d) => `- ${d.date}（${(d.size / 1024).toFixed(1)} KB）`).join('\n')
            : '暂时还没有任何日期的录音记录。';
        } else if (name === 'voicelog_search') {
          const hits = await searchText({ query: args.query, days: args.days ?? 7 });
          text = hits.length
            ? hits.map((h) => `[${h.date} ${String(h.start || '').slice(11, 16)} · ${h.source === 'dictation' ? '口述' : (h.speaker || '硬件')}] ${h.text}`).join('\n')
            : `最近 ${args.days ?? 7} 天没有搜到包含「${args.query}」的内容。`;
        } else if (name === 'voicelog_status') {
          text = JSON.stringify(getStatusSummary(), null, 2);
        } else {
          return fail(-32601, `未知工具：${name}`);
        }
        return ok({ content: [{ type: 'text', text }] });
      } catch (err) {
        return ok({ isError: true, content: [{ type: 'text', text: `调用失败：${err.message}` }] });
      }
    }
    return fail(-32601, `Method not found: ${method}`);
  }

  return {
    getDayData,
    listDays,
    getLatestDictations,
    getLatestBundle,
    searchText,
    fireWebhook,
    notifyWebhook,
    handleMcpRpc,
    MCP_TOOLS,
  };
}
