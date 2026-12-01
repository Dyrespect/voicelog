// 把 hotwords.txt 同步到阿里百炼热词表（paraformer-realtime-v2，热词免费）。
// 自动读取 data/config.json 和环境变量，并自动把生成的 vocabulary_id 写回 data/config.json。
// 也可以直接在网页管理后台「语音与 API → 专属热词表」里可视化操作。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfigStore } from './src/config.mjs';

const SERVER_DIR = path.dirname(fileURLToPath(import.meta.url));
const store = createConfigStore({ serverDir: SERVER_DIR });
const cfg = store.get();

const apiKey = cfg.asr.dashscopeApiKey;
const vocabId = cfg.asr.vocabularyId;
if (!apiKey) {
  console.error('缺少阿里百炼 API Key：请在网页后台「语音与 API」配置，或设置环境变量 DASHSCOPE_API_KEY');
  process.exit(2);
}

const words = fs.readFileSync(cfg.paths.hotwordsFile, 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
if (!words.length) {
  console.error('hotwords.txt 为空');
  process.exit(2);
}

const vocabulary = words.map((text) => ({ text, weight: 4, lang: /[\u4e00-\u9fff]/.test(text) ? 'zh' : 'en' }));
const input = vocabId
  ? { action: 'update_vocabulary', vocabulary_id: vocabId, vocabulary }
  : { action: 'create_vocabulary', target_model: cfg.asr.dashscopeModel || 'paraformer-realtime-v2', prefix: 'voicelog', vocabulary };

const res = await fetch('https://dashscope.aliyuncs.com/api/v1/services/audio/asr/customization', {
  method: 'POST',
  headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model: 'speech-biasing', input }),
});
const data = await res.json();
if (!res.ok) { console.error('同步失败', res.status, JSON.stringify(data)); process.exit(1); }

if (vocabId) {
  console.log(`已更新热词表 ${vocabId}（${words.length} 个词）`);
} else {
  const newId = data.output?.vocabulary_id || '';
  if (newId) store.update({ asr: { vocabularyId: newId } });
  console.log(`已新建热词表并写入配置：ASR_VOCABULARY_ID=${newId}（${words.length} 个词）`);
}
