import fs from 'node:fs/promises';
import path from 'node:path';
import { createCos } from './cos.mjs';

/**
 * 可插拔文字存储层（与 cos.mjs 同接口：getText / putText / list）：
 * - 默认 local：直接按天存进本机目录（./data/logs/），零云账号、零费用，支持 Mac / Windows / Linux / Docker。
 * - 可选 cos：腾讯云对象存储，适合多机共享或云端托管。
 */

function safeJoin(rootDir, key) {
  const clean = String(key || '').replace(/^\/+/, '').replace(/\\/g, '/');
  if (!clean || clean.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`非法存储路径：${key}`);
  }
  const full = path.resolve(rootDir, clean);
  const root = path.resolve(rootDir);
  if (full !== root && !full.startsWith(root + path.sep)) {
    throw new Error(`路径越界：${key}`);
  }
  return full;
}

export function createLocalStore({ dir }) {
  const root = path.resolve(dir);

  async function walk(curDir, out) {
    let entries;
    try {
      entries = await fs.readdir(curDir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, out);
      } else if (ent.isFile() && !ent.name.endsWith('.tmp')) {
        const st = await fs.stat(full);
        const rel = path.relative(root, full).split(path.sep).join('/');
        out.push({ key: rel, size: st.size, modified: st.mtime.toISOString() });
      }
    }
  }

  return {
    backend: 'local',
    async getText(key) {
      try {
        return await fs.readFile(safeJoin(root, key), 'utf8');
      } catch (err) {
        if (err?.code === 'ENOENT') return null;
        throw err;
      }
    },
    async putText(key, text) {
      const full = safeJoin(root, key);
      await fs.mkdir(path.dirname(full), { recursive: true });
      const tmp = `${full}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, text, 'utf8');
      await fs.rename(tmp, full);
    },
    async deleteKey(key) {
      try {
        await fs.unlink(safeJoin(root, key));
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    },
    async list(prefix = '') {
      const out = [];
      await walk(root, out);
      const norm = String(prefix || '').replace(/^\/+/, '');
      return out
        .filter((item) => item.key.startsWith(norm))
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    },
  };
}

export function buildStoreFromConfig(storageCfg) {
  if (storageCfg.backend === 'cos') {
    if (!storageCfg.cosSecretId || !storageCfg.cosSecretKey || !storageCfg.cosBucket || !storageCfg.cosRegion) {
      throw new Error('腾讯云 COS 配置不完整（需要 SecretId、SecretKey、Bucket、Region）');
    }
    const cos = createCos({
      secretId: storageCfg.cosSecretId,
      secretKey: storageCfg.cosSecretKey,
      bucket: storageCfg.cosBucket,
      region: storageCfg.cosRegion,
    });
    return { ...cos, backend: 'cos' };
  }
  return createLocalStore({ dir: storageCfg.localDir });
}

/**
 * 动态代理存储：每次调用按最新配置路由，支持在后台切换 local <-> cos 后立即生效，无需重启。
 */
export function createDynamicStorage(getStorageCfg) {
  let cachedSig = '';
  let cached = null;

  function active() {
    const cfg = getStorageCfg();
    const sig = JSON.stringify([cfg.backend, cfg.localDir, cfg.cosSecretId, cfg.cosSecretKey, cfg.cosBucket, cfg.cosRegion]);
    if (!cached || sig !== cachedSig) {
      cached = buildStoreFromConfig(cfg);
      cachedSig = sig;
    }
    return cached;
  }

  return {
    getText: (key) => active().getText(key),
    putText: (key, text, contentType) => active().putText(key, text, contentType),
    list: (prefix) => active().list(prefix),
    backend: () => getStorageCfg().backend,
  };
}

export async function testStorage(storageCfg) {
  const t0 = Date.now();
  const store = buildStoreFromConfig(storageCfg);
  const probeKey = `${storageCfg.prefix || 'voicelog/'}.healthcheck.txt`;
  const stamp = `ok-${Date.now()}`;
  await store.putText(probeKey, stamp, 'text/plain; charset=utf-8');
  const got = await store.getText(probeKey);
  if (store.deleteKey) await store.deleteKey(probeKey);
  if (got !== stamp) throw new Error('读写回校验不一致');
  const ms = Date.now() - t0;
  return {
    ok: true,
    latencyMs: ms,
    message: storageCfg.backend === 'cos'
      ? `腾讯云 COS（${storageCfg.cosBucket}）读写正常，耗时 ${ms} ms`
      : `本地目录（${storageCfg.localDir}）读写正常，耗时 ${ms} ms`,
  };
}
