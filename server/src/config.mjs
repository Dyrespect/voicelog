import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/**
 * 随身录音统一配置管理：
 * - 零依赖读取同目录或父目录 .env（如存在），再叠加 ./data/config.json。
 * - 首次启动缺密钥不崩溃：自动生成随机管理口令、设备令牌与口述口令；
 *   默认本地目录存文字（./data/logs），未填识别密钥时进入演示模式（mock），
 *   用户打开浏览器后台填好 API Key 后立即热生效，无需重启。
 */

export function parseEnvFile(file) {
  const out = {};
  if (!file || !fs.existsSync(file)) return out;
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

export function normalizeBasePath(bp) {
  const s = String(bp || '').trim();
  if (!s || s === '/') return '';
  return '/' + s.replace(/^\/+|\/+$/g, '');
}

function genToken(bytes = 18) {
  return randomBytes(bytes).toString('base64url');
}

function splitList(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  return String(val || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

function splitLangs(val) {
  if (Array.isArray(val)) return val.map((s) => String(s).trim()).filter(Boolean);
  const arr = String(val || '').split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
  return arr.length ? arr : ['zh'];
}

export function detectLanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const [name, list] of Object.entries(ifaces)) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      // 过滤掉代理虚拟网卡（198.18.x.x）和链路本地（169.254.x.x），避免误导新手
      if (item.address.startsWith('198.18.') || item.address.startsWith('169.254.')) continue;
      const isRealLan = /^(192\.168\.|10\.|172\.(1[6-9]|2\d|3[01])\.)/.test(item.address) && !/^(utun|tun|tap|docker|bridge|lo)/i.test(name);
      out.push({ name, address: item.address, priority: isRealLan ? 0 : 1 });
    }
  }
  return out.sort((a, b) => a.priority - b.priority).map(({ name, address }) => ({ name, address }));
}

export function resolveDataDir(serverDir, env = process.env) {
  const raw = env.VOICELOG_DATA_DIR || path.join(serverDir, 'data');
  return path.resolve(serverDir, raw);
}

export function defaultConfig({ serverDir, env = process.env, fileEnv = {} }) {
  const get = (k, dflt = '') => (env[k] !== undefined && env[k] !== '' ? env[k] : (fileEnv[k] !== undefined && fileEnv[k] !== '' ? fileEnv[k] : dflt));
  const dataDir = resolveDataDir(serverDir, { ...fileEnv, ...env });
  const hasDashscope = Boolean(get('DASHSCOPE_API_KEY'));
  const hasOpenaiAsr = Boolean(get('ASR_OPENAI_BASE_URL'));
  const hasCos = Boolean(get('COS_SECRET_ID') && get('COS_SECRET_KEY') && get('COS_BUCKET') && get('COS_REGION'));

  const envProvider = get('ASR_PROVIDER');
  const provider = ['dashscope', 'openai_compat', 'mock'].includes(envProvider)
    ? envProvider
    : hasDashscope
      ? 'dashscope'
      : hasOpenaiAsr
        ? 'openai_compat'
        : 'mock';

  const envStorage = get('STORAGE_BACKEND');
  const storageBackend = ['local', 'cos'].includes(envStorage)
    ? envStorage
    : hasCos
      ? 'cos'
      : 'local';

  const vadModeRaw = get('VAD_MODE', 'shadow');
  const vadMode = ['shadow', 'on', 'off'].includes(vadModeRaw) ? vadModeRaw : 'shadow';

  const explicitAdmin = get('ADMIN_PASSWORD') || get('ADMIN_TOKEN');
  const explicitWhitelist = splitList(get('XIAOZHI_DEVICES', ''));
  const allowAllRaw = get('ALLOW_ALL_DEVICES', '');
  const allowAll = allowAllRaw !== '' ? allowAllRaw === 'true' : explicitWhitelist.length === 0;

  return {
    version: 3,
    server: {
      host: get('HOST', '0.0.0.0'),
      port: Number(get('PORT', '8796')) || 8796,
      basePath: normalizeBasePath(get('BASE_PATH', '')),
      publicBase: get('PUBLIC_BASE', '').replace(/\/+$/, ''),
      publicWs: get('PUBLIC_WS', '').replace(/\/+$/, ''),
      flushMs: Number(get('FLUSH_MS', '10000')) || 10000,
    },
    auth: {
      requireAdminAuth: Boolean(explicitAdmin) || get('REQUIRE_ADMIN_AUTH', 'false') === 'true',
      adminToken: explicitAdmin || genToken(18),
      deviceToken: get('DEVICE_TOKEN') || genToken(18),
      talkToken: get('TALK_TOKEN') || genToken(16),
    },
    asr: {
      provider,
      dashscopeApiKey: get('DASHSCOPE_API_KEY', ''),
      dashscopeModel: get('ASR_MODEL', 'paraformer-realtime-v2'),
      vocabularyId: get('ASR_VOCABULARY_ID', ''),
      languageHints: splitLangs(get('ASR_LANGUAGE_HINTS', 'zh')),
      openaiBaseUrl: get('ASR_OPENAI_BASE_URL', 'http://127.0.0.1:8000/v1').replace(/\/+$/, ''),
      openaiApiKey: get('ASR_OPENAI_API_KEY', ''),
      openaiModel: get('ASR_OPENAI_MODEL', 'whisper-1'),
      openaiLanguage: get('ASR_OPENAI_LANGUAGE', 'zh'),
    },
    llm: {
      enabled: get('LLM_ENABLED', 'true') !== 'false',
      baseUrl: get('LLM_BASE_URL', 'https://dashscope.aliyuncs.com/compatible-mode/v1').replace(/\/+$/, ''),
      apiKey: get('LLM_API_KEY', ''),
      model: get('TITLE_MODEL', 'qwen-flash'),
    },
    storage: {
      backend: storageBackend,
      localDir: path.resolve(serverDir, get('LOCAL_STORAGE_DIR', path.join(dataDir, 'logs'))),
      prefix: get('VOICELOG_PREFIX', 'voicelog/'),
      cosSecretId: get('COS_SECRET_ID', ''),
      cosSecretKey: get('COS_SECRET_KEY', ''),
      cosBucket: get('COS_BUCKET', ''),
      cosRegion: get('COS_REGION', 'ap-guangzhou'),
    },
    vad: {
      mode: vadMode,
      speakerThreshold: Number(get('SPEAKER_THRESHOLD', '0.6')) || 0.6,
    },
    devices: {
      allowAll,
      whitelist: explicitWhitelist,
    },
    agent: {
      webhookUrl: get('WEBHOOK_URL', '').trim(),
      webhookSecret: get('WEBHOOK_SECRET', '').trim(),
      pushOnDictation: get('WEBHOOK_ON_DICTATION', 'true') !== 'false',
      pushOnConversation: get('WEBHOOK_ON_CONVERSATION', 'true') !== 'false',
    },
    paths: {
      dataDir,
      dbFile: path.resolve(serverDir, get('VOICELOG_DB', path.join(dataDir, 'voiceprints.db'))),
      firmwareDir: path.resolve(serverDir, get('FIRMWARE_DIR', path.join(dataDir, 'firmware'))),
      hotwordsFile: path.resolve(serverDir, get('HOTWORDS_FILE', path.join(serverDir, 'hotwords.txt'))),
      modelsDir: path.resolve(serverDir, get('MODELS_DIR', path.join(serverDir, 'models'))),
    },
  };
}

function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      out[k] = deepMerge(base[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

const SECRET_FIELDS = [
  ['auth', 'adminToken'],
  ['auth', 'deviceToken'],
  ['auth', 'talkToken'],
  ['asr', 'dashscopeApiKey'],
  ['asr', 'openaiApiKey'],
  ['llm', 'apiKey'],
  ['storage', 'cosSecretId'],
  ['storage', 'cosSecretKey'],
  ['agent', 'webhookSecret'],
];

const MASK_SENTINEL = '••••••••';

function maskSecret(val) {
  if (!val) return '';
  if (val.length <= 8) return MASK_SENTINEL;
  return `${val.slice(0, 4)}…${val.slice(-4)}`;
}

export function createConfigStore({ serverDir, env = process.env, configFile = null } = {}) {
  const envFilePath = env.VOICELOG_ENV || (fs.existsSync(path.join(serverDir, '.env')) ? path.join(serverDir, '.env') : path.join(serverDir, '..', '.env'));
  const fileEnv = parseEnvFile(envFilePath);
  const defaults = defaultConfig({ serverDir, env, fileEnv });
  const filePath = configFile || path.join(defaults.paths.dataDir, 'config.json');

  let current = defaults;
  let createdFresh = false;

  if (fs.existsSync(filePath)) {
    try {
      const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      current = deepMerge(defaults, saved);
    } catch (err) {
      console.error(`[config] 读取 ${filePath} 失败，使用默认配置：${err.message}`);
    }
  } else {
    createdFresh = true;
    persist(current);
  }

  function sanitize(cfg) {
    cfg.server.basePath = normalizeBasePath(cfg.server.basePath);
    cfg.server.publicBase = String(cfg.server.publicBase || '').trim().replace(/\/+$/, '');
    cfg.server.publicWs = String(cfg.server.publicWs || '').trim().replace(/\/+$/, '');
    cfg.server.port = Number(cfg.server.port) || 8796;
    cfg.asr.provider = ['dashscope', 'openai_compat', 'mock'].includes(cfg.asr.provider) ? cfg.asr.provider : 'mock';
    cfg.asr.openaiBaseUrl = String(cfg.asr.openaiBaseUrl || '').trim().replace(/\/+$/, '');
    cfg.asr.languageHints = splitLangs(cfg.asr.languageHints);
    cfg.llm.baseUrl = String(cfg.llm.baseUrl || '').trim().replace(/\/+$/, '');
    cfg.llm.enabled = Boolean(cfg.llm.enabled);
    cfg.storage.backend = ['local', 'cos'].includes(cfg.storage.backend) ? cfg.storage.backend : 'local';
    cfg.storage.prefix = String(cfg.storage.prefix || 'voicelog/').replace(/^\/+/, '');
    if (cfg.storage.prefix && !cfg.storage.prefix.endsWith('/')) cfg.storage.prefix += '/';
    cfg.vad.mode = ['shadow', 'on', 'off'].includes(cfg.vad.mode) ? cfg.vad.mode : 'shadow';
    cfg.vad.speakerThreshold = Math.min(0.95, Math.max(0.3, Number(cfg.vad.speakerThreshold) || 0.6));
    cfg.auth.requireAdminAuth = Boolean(cfg.auth.requireAdminAuth);
    cfg.devices.allowAll = Boolean(cfg.devices.allowAll);
    cfg.devices.whitelist = [...new Set(splitList(cfg.devices.whitelist))];
    cfg.agent = cfg.agent || {};
    cfg.agent.webhookUrl = String(cfg.agent.webhookUrl || '').trim();
    cfg.agent.webhookSecret = String(cfg.agent.webhookSecret || '').trim();
    cfg.agent.pushOnDictation = cfg.agent.pushOnDictation !== false;
    cfg.agent.pushOnConversation = cfg.agent.pushOnConversation !== false;
    return cfg;
  }

  function persist(cfg) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  }

  current = sanitize(current);

  /** 对前端返回的脱敏视图（保留 hasXxx 布尔值，不回传明文密钥，但 auth 里的口令可在管理台复制给设备/手机） */
  function toPublicView() {
    const c = structuredClone(current);
    const has = {};
    for (const [section, field] of SECRET_FIELDS) {
      const val = c[section]?.[field] || '';
      has[`${section}.${field}`] = Boolean(val);
      if (section !== 'auth') {
        c[section][field] = val ? maskSecret(val) : '';
      }
    }
    return { ...c, _has: has };
  }

  /** 应用来自管理后台的补丁：密钥字段留空或仍为脱敏值时保留原值，传入 "__CLEAR__" 时显式清空 */
  function update(patch) {
    const next = structuredClone(current);
    const allowedSections = ['server', 'auth', 'asr', 'llm', 'storage', 'vad', 'devices', 'agent'];
    for (const sec of allowedSections) {
      if (!patch || !patch[sec] || typeof patch[sec] !== 'object') continue;
      for (const [k, v] of Object.entries(patch[sec])) {
        if (v === undefined) continue;
        const isSecret = SECRET_FIELDS.some(([s, f]) => s === sec && f === k);
        if (isSecret) {
          if (v === '__CLEAR__') {
            next[sec][k] = '';
          } else if (typeof v === 'string' && v.trim() && !v.includes('…') && v !== MASK_SENTINEL) {
            next[sec][k] = v.replace(/[\r\n\t]+/g, '').trim();
          }
          continue;
        }
        next[sec][k] = v;
      }
    }
    current = sanitize(next);
    persist(current);
    return current;
  }

  /** 获取当前有效的大模型 API Key（使用百炼兼容地址且未单独填 llm.apiKey 时自动复用百炼 Key） */
  function effectiveLlmKey() {
    if (current.llm.apiKey) return current.llm.apiKey;
    if (current.llm.baseUrl.includes('dashscope.aliyuncs.com')) return current.asr.dashscopeApiKey || '';
    return '';
  }

  return {
    filePath,
    createdFresh,
    get: () => current,
    toPublicView,
    update,
    effectiveLlmKey,
  };
}
