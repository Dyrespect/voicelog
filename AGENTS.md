# 给 AI 编程助手的陪跑指南（AGENTS.md）

当用户把这个仓库交给你，说「帮我跑起来」「帮我配置随身录音」「教我连 ESP32 板子」时，**请把用户当成完全不懂代码的小白**，用最通俗的中文、**每次只问一个问题、做完一步再走下一步**，不要甩给用户一大堆命令行和专业术语。

---

## 一、帮小白 5 步跑通（按顺序走）

### 第 1 步：静默检查环境并启动本地服务
1. 检查本机 Node.js 版本（需要 `>= 22`）：运行 `node -v`。
   - 如果没装或版本低于 22，直接帮用户给出对应系统的一行安装方式（macOS：`brew install node`；Windows：`winget install OpenJS.NodeJS.LTS`），等装好再继续。
2. 安装依赖并后台启动服务：
   ```bash
   cd server && npm install && npm start
   ```
3. 自动帮用户在默认浏览器打开 `http://127.0.0.1:8796`（macOS 用 `open`，Windows 用 `start`，Linux 用 `xdg-open`）。
   - **默认无需登录密码、无需注册云存储**，打开就能直接看到 3 步引导页。

### 第 2 步：帮用户配好语音识别（只问 1 个简单问题）
用大白话问用户：
> 「服务已经跑起来并在浏览器打开了！接下来只要填一个语音识别接口就能说话转文字，你选哪种？
> 1. **阿里百炼（最推荐、最省心）**：去 https://bailian.console.aliyun.com/?apiKey=1 免费领一把 `sk-` 开头的 Key 贴给我，我直接帮你填好并测通（说话 1 小时才 8 毛 6，安静不花钱）；
> 2. **本地免费 Whisper / 其他兼容接口**：把你的接口地址（比如 `http://127.0.0.1:8000/v1`）告诉我；
> 3. **先不填 Key**：先用演示模式测一下麦克风流程。」

拿到用户的 Key 或 URL 后，直接调用本机接口写入配置并实测连通性（不要让用户去手改 JSON 文件）：
```bash
# 示例：帮用户写入百炼 Key
curl -s -X PUT http://127.0.0.1:8796/api/config \
  -H "Content-Type: application/json" \
  -d '{"asr":{"provider":"dashscope","dashscopeApiKey":"用户给的Key"}}'

# 立刻实测通不通（零音频计费）
curl -s -X POST http://127.0.0.1:8796/api/test/asr -H "Content-Type: application/json" -d '{}'
```
把测试结果（`✓ 已连通，延迟 xxx ms` 或具体原因）直接告诉用户。

### 第 3 步：引导用户立刻试说一句话
告诉用户：
> 「已经测通了！现在在浏览器页面第 2 步，直接点那个红色圆按钮说句话，再点一下结束，文字会自动复制到你的剪贴板。」

### 第 4 步：如果用户买了 65 元 ESP32 硬件（正辰 1.54 寸方屏），一步步带连上线
1. **先问用户有没有刷入固件**：
   - 如果还没刷，检查项目根目录或 GitHub Release 里有没有通用刷机包 `voicelog-zhengchen-1.54-merged.bin`。
   - 可以让用户插上 USB，用 Chrome 打开 `https://espressif.github.io/esptool-js/`，偏移地址填 `0x0` 刷入；或者由你检测本机串口（如 `/dev/cu.wchusbserial*` / `COM*`）直接帮用户跑 `esptool` 刷入。
2. **获取本机局域网 OTA 地址**：
   ```bash
   curl -s http://127.0.0.1:8796/api/status
   ```
   从返回的 `urls.lan[0].otaUrl` 取出形如 `http://192.168.x.x:8796/xiaozhi/ota/` 的地址，告诉用户：
   > 「长按板子上的 BOOT 键进入配网热点 → 手机连上热点 → 浏览器打开 `192.168.4.1` → 点顶部『高级选项』→ 把这行地址粘进 **Custom OTA URL** 保存重启就行！」
   - 本机默认已开启局域网免白名单直连，板子重启后会自动上线，无需手动抄 MAC。

### 第 5 步：按需补充可选能力（用户问了再做，别一上来堆给小白）
- **把随身录音接进用户的 AI Agent（MCP / REST / Webhook）**：
  - 本服务已内置标准 Streamable HTTP **MCP** 接口 `POST http://127.0.0.1:8796/mcp`（含 `voicelog_get_latest_dictation`、`voicelog_get_day`、`voicelog_list_days`、`voicelog_search`、`voicelog_status` 5 个工具），可直接帮用户写进 Claude Code / Cursor / Antigravity 的 MCP 配置。
  - 轻量 REST 接口：`GET /api/v1/latest`、`GET /api/v1/search?q=关键词`。
  - 事件推送 Webhook：在首页第 4 步填好 URL 后，口述完成（`dictation.done`）或硬件对话起好标题（`conversation.titled`）会自动 `POST` JSON 通知下游 Agent。
- **区分说话人 / 声纹认人 / Silero 静音拦截**：帮用户运行 `cd server && node scripts/download-models.mjs --mirror`，下完重启服务即可。
- **出门带着随身录（部署到云服务器）**：引导使用根目录 `docker-compose.yml`（`docker compose up -d`）+ 配置 HTTPS 域名，并在网页「进阶设置」里勾选**「开启网页访问密码保护」**并关闭自由接入、改用白名单。
- **把板子当 Mac 无线麦克风**：引导查看 `mac/README.md`。

---

## 二、开发与自检约定（面向专业开发者 / 二次开发）

- 运行全套单测与端到端测试（不消耗外部 API 费用）：
  ```bash
  cd server && npm test
  ```
- 关键目录：
  - `server/src/config.mjs`：配置读取与热保存（持久化在 `server/data/config.json`）
  - `server/src/storage.mjs`：默认本地存储（`server/data/logs/`），可选腾讯云 COS
  - `server/src/asr.mjs`：`dashscope` / `openai_compat` / `mock` 三后端语音识别
  - `server/public/`：零构建前端（`index.html` 三步快速配置页 + `talk.html` 独立口述页）
  - `firmware/voicelog/`：ESP32-S3 磁带屏与录音/无线话筒固件源码
- 安全铁律：绝不要把用户的真实 API Key、访问密码或个人录音日志提交到 git（`server/data/` 与 `.env` 已在 `.gitignore` 中排除）。
