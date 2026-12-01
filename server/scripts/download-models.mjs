#!/usr/bin/env node
/**
 * 一键下载可选的本地 ONNX 模型（总计约 35 MB）到 server/models/：
 * - silero_vad.onnx     （Silero VAD 人声静音过滤）
 * - campplus_zh.onnx    （3D-Speaker CAM++ 中文声纹识别）
 * - segmentation.onnx   （Pyannote 3.0 说话人切分）
 *
 * 用法：
 *   npm run download-models
 *   node scripts/download-models.mjs --mirror   # 国内网络可用 GitHub 代理前缀（或传 --proxy https://...）
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MODELS_DIR = path.join(SERVER_DIR, 'models');
fs.mkdirSync(MODELS_DIR, { recursive: true });

const args = process.argv.slice(2);
const proxyIdx = args.indexOf('--proxy');
const proxyPrefix = proxyIdx >= 0
  ? args[proxyIdx + 1].replace(/\/?$/, '/')
  : args.includes('--mirror')
    ? 'https://gh-proxy.com/'
    : '';

const wrap = (url) => (proxyPrefix ? `${proxyPrefix}${url}` : url);

async function downloadFile(url, dest) {
  console.log(`正在下载：${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest, buf);
  console.log(`✓ 已保存 ${path.basename(dest)}（${(buf.length / 1024 / 1024).toFixed(2)} MB）`);
}

const directModels = [
  {
    name: 'silero_vad.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
  },
  {
    name: 'campplus_zh.onnx',
    url: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx',
  },
];

for (const m of directModels) {
  const dest = path.join(MODELS_DIR, m.name);
  if (fs.existsSync(dest)) {
    console.log(`- 跳过已存在：${m.name}`);
    continue;
  }
  await downloadFile(wrap(m.url), dest);
}

const segDest = path.join(MODELS_DIR, 'segmentation.onnx');
if (fs.existsSync(segDest)) {
  console.log('- 跳过已存在：segmentation.onnx');
} else {
  const tarUrl = wrap('https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2');
  const tmpTar = path.join(MODELS_DIR, 'pyannote-seg.tar.bz2');
  await downloadFile(tarUrl, tmpTar);
  try {
    execFileSync('tar', ['-xjf', tmpTar, '-C', MODELS_DIR]);
    const extracted = path.join(MODELS_DIR, 'sherpa-onnx-pyannote-segmentation-3-0', 'model.onnx');
    fs.renameSync(extracted, segDest);
    fs.rmSync(path.join(MODELS_DIR, 'sherpa-onnx-pyannote-segmentation-3-0'), { recursive: true, force: true });
    console.log('✓ 已解压 segmentation.onnx');
  } finally {
    fs.rmSync(tmpTar, { force: true });
  }
}

console.log('\n全部模型准备完成，重启服务端后即可在控制台「声纹与模型」看到已加载状态。');
