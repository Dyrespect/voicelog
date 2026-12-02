<p align="center">
  <img src="logo.png" width="220" alt="随身录音 VoiceLog">
</p>

<h1 align="center">随身录音（VoiceLog）</h1>

<p align="center">
  <strong>65 元开源 ESP32 复古磁带机 · 网页一键口述 · 电脑无线话筒 · 内置 MCP / Webhook 直连 AI Agent</strong><br>
  出门不用记，开机就录；原始声音在内存转完文字立即销毁，只留带时间与说话人的本地 Markdown，不绑任何会员。
</p>

<p align="center">
  <a href="https://github.com/Dyrespect/voicelog/releases/tag/v3.0.0"><img src="https://img.shields.io/badge/Release-v3.0.0%20免编译直刷-d23f2a?style=flat-square" alt="Release v3.0.0"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache%202.0-1e7d4f?style=flat-square" alt="Apache-2.0"></a>
  <a href="#第-4-步接上你的-ai-agent内置-mcp--rest--webhook"><img src="https://img.shields.io/badge/AI%20Agent-MCP%20%7C%20REST%20%7C%20Webhook-1f5fd1?style=flat-square" alt="MCP / REST / Webhook"></a>
</p>

<table>
<tr>
<td width="50%" align="center">
  <img src="photos/hardware-angle.jpg" width="100%" alt="65元 ESP32-S3 复古磁带机实拍（斜拍）"><br>
  <sub><b>65 元现成焊好板子实拍</b> · 亚克力透明外壳 + 240×240 复古磁带屏</sub>
</td>
<td width="50%" align="center">
  <img src="photos/hardware-live.jpg" width="100%" alt="65元 ESP32-S3 复古磁带机实时字幕实拍"><br>
  <sub><b>实时中文滚动字幕</b> · 平时自动熄屏省电，拿起来看是一盘在转的小磁带</sub>
</td>
</tr>
</table>

---

## 🤖 完全不懂代码？把仓库丢给你的 AI 一句话搞定

下载或克隆本仓库后，直接把文件夹拖进 **Claude Code / Cursor / Trae / Antigravity / Codex**，发送下面这一句话即可：

> **`请先阅读本项目的 AGENTS.md，把我当成完全不懂代码的新手，一步一步帮我把随身录音在电脑上跑起来、配好语音 API，并教我连上 ESP32 板子。`**

仓库内已写好完整的 AI 陪跑指引（[`AGENTS.md`](AGENTS.md) / [`CLAUDE.md`](CLAUDE.md)），你的 AI 会自动检查环境、启动本机服务、打开引导网页并一步步陪你测通接口。

---

## 一眼看懂：它能干什么？

它不是必须掏出手机点开的录音 App，而是一套**从 65 元硬件 → 手机/电脑网页 → 本地 AI Agent** 全部打通的个人语音基础设施：

| 形态 | 怎么用 | 适合什么场景 |
| --- | --- | --- |
| **📼 65 元 ESP32 复古磁带机** | 买现成焊好的正辰 1.54 寸方屏，开机就录、1 分钟自动熄屏、断网自带约 25 分钟缓存、有网自动补传 | 开会、拜访客户、散步闲聊，出门不用掏手机记笔记 |
| **🎙️ 网页一键口述（手机/电脑）** | 浏览器打开 `http://<地址>/talk/`，点一下红钮随便说多久，再点一下自动复制全文并同步历史 | 给微信/飞书/AI 输大段话，不用一直按着语音键怕断 |
| **🎧 电脑局域网无线话筒** | 在板子上**连按两下音量 `+` 键**一键切换，配合 [`mac/voicelog-mic.py`](mac/README.md) 变身无线领夹麦 | 在房间边走边跟电脑里的 AI 语音对话或口述写文档 |
| **🔌 AI Agent 开放接口** | 内置标准 **MCP**（`/mcp`）、**REST**（`/api/v1/latest`）与 **Webhook** 事件推送 | 让 Claude Code / Cursor / Antigravity / OpenClaw / n8n 直接读取你刚说的话去干活 |

---

## 网页后台与功能界面一览

本机运行**零登录密码墙**，打开 `http://127.0.0.1:8796` 直接进入一页式四步引导界面；专业选项全部收进底部折叠抽屉，不干扰新手。

<p align="center">
  <img src="photos/web-console.png" width="760" alt="一页式四步引导配置后台：填Key、试说、连板子、接MCP">
  <br><sub><b>快速配置页</b>：填 1 把 Key → 当场开口试一句 → 复制 1 行地址连 65 元板子 → 一键复制 MCP 接 AI</sub>
</p>

<table>
<tr>
<td width="64%" align="center" valign="top">
  <img src="photos/web-logs.png" width="100%" alt="每日随身记录与费用统计后台"><br>
  <sub><b>每日记录与账单页</b>：按天归档、声纹区分说话人、大模型自动起标题、今日估算费用一目了然，一键复制/下载 Markdown</sub>
</td>
<td width="36%" align="center" valign="top">
  <img src="photos/web-talk.png" width="100%" alt="手机与电脑通用的一键口述页"><br>
  <sub><b>独立全屏口述页（<code>/talk/</code>）</b>：支持手机浏览器添加到主屏幕，点一下说、再点一下复制</sub>
</td>
</tr>
</table>

---

## 自己动手：四步上手（本机电脑 2 分钟跑通，不用云服务器）

### 第 1 步：启动本机后台（只需 Node.js ≥ 22，不用手写 `.env`）

```bash
git clone https://github.com/Dyrespect/voicelog.git
cd voicelog/server
npm install
npm start
```

启动后直接用浏览器打开：**`http://127.0.0.1:8796`**（本机默认免登录直进，全部文字保存在 `server/data/logs/`）。

### 第 2 步：在网页里填 1 个 API Key，立刻开口试一句

- **最省心推荐（阿里百炼）**：粘贴 1 把 `sk-` 开头的阿里百炼 API Key，点**「保存并测一下通不通」**——语音转文字（约 **0.86 元/小时开口说话**，安静不计费）和自动起对话标题一次配齐。
- **想完全免费离线跑**：切换到「本地 Whisper / 其他接口」，填入你的 `Base URL`（原生兼容 Faster-Whisper / Whisper.cpp / FunASR / 硅基流动 / OpenAI）。
- 填好后直接滑到页面**第 2 步**，点红色大按钮就能当场对着麦克风试一句，不用买硬件也能先体验完整流程。

### 第 3 步：连上 65 元 ESP32 小磁带机（可选，免装开发软件）

现已官方提供**两款常见 1.54 寸现成焊好板子**的免编译通用固件（[Release v3.0.0](https://github.com/Dyrespect/voicelog/releases/tag/v3.0.0)）：
- **正辰 1.54 寸 WiFi 方屏**（ESP32-S3 16MB/8MB，约 60–70 元）→ 下载 `voicelog-zhengchen-1.54-merged.bin`
- **Spotpear 小木马 1.54 寸**（`sp-esp32-s3-1.54-muma`，ESP32-S3 16MB/8MB）→ 下载 `voicelog-spotpear-1.54-muma-merged.bin`

1. **浏览器 30 秒刷入通用固件**（免编译、免装 ESP-IDF）：
   按对应板型下载上述 **`*-merged.bin`** → 数据线连电脑 → Chrome 打开 [ESP 网页刷机工具](https://espressif.github.io/esptool-js/) → 烧录地址填 **`0x0`** → 点击刷入。
2. **手机配网粘一行地址**：
   长按板子 `BOOT` 键进热点 → 手机连上热点后打开 `192.168.4.1` → 点顶部**「高级选项」** → 把电脑网页第 3 步高亮的那行地址（`http://<你电脑局域网IP>:8796/xiaozhi/ota/`）粘进 **Custom OTA URL** 保存重启。
3. **开机自动上线**：
   本机默认局域网免白名单直连，板子重启后直接开始录音，实时文字和历史对话自动出现在「每日记录」里。

### 第 4 步：接上你的 AI Agent（内置 MCP · REST · Webhook）

从硬件随身录音到手机网页口述，所有文字直接对你的 AI 助手开放：

- **标准 MCP 接口（Streamable HTTP）**：直接配置 **`http://127.0.0.1:8796/mcp`**（网页第 4 步支持一键复制 JSON），兼容 Claude Code / Cursor / Antigravity / Dify / OpenClaw，开箱自带 5 个工具：
  - `voicelog_get_latest_dictation`（拉取最新网页口述）
  - `voicelog_get_day`（读取某天完整对话 Markdown）
  - `voicelog_list_days`（列出已有记录日期）
  - `voicelog_search`（跨天全文检索原话）
  - `voicelog_status`（查看设备在线状态与今日费用）
- **极简 REST API**：`GET /api/v1/latest` · `GET /api/v1/search?q=关键词`，方便接 iOS 快捷指令、Raycast 或自定义脚本。
- **实时 Webhook 推送**：在网页第 4 步填入回调地址，口述结束（`dictation.done`）或一段对话起好标题（`conversation.titled`）后立刻 POST JSON 通知你的飞书机器人、n8n 或个人 Agent。

---

## 核心卖点与真实硬件规格（不吹牛，优缺点写明白）

| 维度 | 实测表现与说明 |
| --- | --- |
| **硬件成本** | 现成焊好的正辰 1.54 寸 ESP32-S3 方屏（16MB 闪存 / 8MB PSRAM），约 **60–70 元**，无需自己焊电路 |
| **使用成本** | 阿里百炼按开口说话时长计费约 **0.86 元/小时**，服务端静音门限/VAD 自动拦截无人声时段；也可换本地 Whisper **0 元**运行 |
| **声音隐私** | 原始音频只在内存中流式转写后**立即销毁**，硬盘与云端只留纯文本 Markdown；声纹与 VAD 全在自己机器上算 |
| **实测续航** | 电池熄屏连续录音，满电到 10% 低电自动保护实测 **6 小时 35 分**（比不上动辄几十小时的千元商业录音卡，亮屏更耗电） |
| **断网容灾** | 没网时照样录，板子 PSRAM 缓存最近约 **25 分钟**音频（超出滚动覆盖最早部分），连回 Wi-Fi 后自动补传 |
| **联网方式** | 仅支持 2.4GHz Wi-Fi（无内置 SIM 卡），出门长时录音需连手机热点；不支持手机物理通话内录 |
| **省电机制** | 用电池约 **1 分钟自动熄屏**（插电常亮）→ 熄屏后 Wi-Fi 攒批上传再休眠 → 电量到 **10%** 先停录把缓存传完再深睡 |
| **按键操作** | **单击 `BOOT`**：开始/停止录音 · **双击 `BOOT`**：进入声纹名单 · **长按 `BOOT`**：进入配网热点 · **连按两下音量 `+`**：切换 Mac 无线话筒 · **音量键**：平时调亮度/息屏，在声纹页上下选人 |

### 后台数据流转

```mermaid
flowchart LR
  A["65元 ESP32 / 网页口述"] --> B["自己的电脑或服务器"]
  B --> C{"有人在说话?"}
  C -->|没有| D["直接丢弃 · 0费用"]
  C -->|有| E["流式转文字 · 原声即删"]
  E --> F["本地声纹认人 (CAM++)"]
  F --> G["按天存 Markdown + LLM 起标题"]
  G --> H["MCP / REST / Webhook 喂给 AI Agent"]
```

---

## 复古磁带 11 屏全景预览

240×240 纯黑底，中文宋体搭配等宽数字。用浏览器打开 [`design/各状态屏_初稿.html`](design/各状态屏_初稿.html) 或 [`design/录音中一屏_定稿.html`](design/录音中一屏_定稿.html) 可交互预览动画；磁带、指示灯、滚轮与 VU 表零件全在 `design/固件素材/png/`，打包方式见 [`design/固件素材/README.md`](design/固件素材/README.md)。

<table>
<tr>
<td width="33%" align="center" valign="top"><b>开机</b><br><img src="screens/boot.png" width="190" alt="开机"><br><sub>通电首屏，显示当前真实固件版本号。</sub></td>
<td width="33%" align="center" valign="top"><b>连接中</b><br><img src="screens/connecting.png" width="190" alt="连接中"><br><sub>正在连 Wi-Fi 与后台；此时已开机即录并先缓存在本机。</sub></td>
<td width="33%" align="center" valign="top"><b>录音中</b><br><img src="screens/recording.png" width="190" alt="录音中"><br><sub>平时就是这一屏：左下累计时长，底部实时滚动最新字幕。</sub></td>
</tr>
<tr>
<td width="33%" align="center" valign="top"><b>断网攒录</b><br><img src="screens/offline.png" width="190" alt="断网攒录"><br><sub>路上没信号照样录，最多暂存约 25 分钟，有网自动补传。</sub></td>
<td width="33%" align="center" valign="top"><b>补传中</b><br><img src="screens/upload.png" width="190" alt="补传中"><br><sub>恢复联网后优先补传离线缓存，传完无缝切回实时字幕。</sub></td>
<td width="33%" align="center" valign="top"><b>已停止</b><br><img src="screens/stopped.png" width="190" alt="已停止"><br><sub>单击 BOOT 停录，磁带停转；插电时右上电量实时上涨。</sub></td>
</tr>
<tr>
<td width="33%" align="center" valign="top"><b>声纹名单</b><br><img src="screens/people.png" width="190" alt="声纹名单"><br><sub>双击 BOOT 进入，音量键上下选人，已登记显示「已录」。</sub></td>
<td width="33%" align="center" valign="top"><b>录声纹</b><br><img src="screens/enroll.png" width="190" alt="录声纹"><br><sub>单击开始说 15 秒，倒计时归零自动入库，用于区分说话人。</sub></td>
<td width="33%" align="center" valign="top"><b>升级中</b><br><img src="screens/update.png" width="190" alt="升级中"><br><sub>后台发布新固件时自动 OTA 下载并重启更新。</sub></td>
</tr>
<tr>
<td width="33%" align="center" valign="top"><b>配网设置</b><br><img src="screens/setup.png" width="190" alt="配网设置"><br><sub>长按 BOOT 开启热点，手机连上访问 192.168.4.1 配网与填 OTA。</sub></td>
<td width="33%" align="center" valign="top"><b>低电保护</b><br><img src="screens/sleep.png" width="190" alt="低电保护"><br><sub>电量降至 10% 时先停录并把缓存传完，再彻底深睡防丢数据。</sub></td>
<td width="33%" align="center" valign="middle"><sub>全部 11 屏设计稿、像素切片与 LVGL 代码均已随本仓库开源。</sub></td>
</tr>
</table>

---

## 进阶用法：云服务器随身用、本地声纹模型与无线话筒

- **部署到自己的云服务器（出门连手机热点随时随地录）**：
  ```bash
  docker compose up -d --build
  ```
  配好 HTTPS 反代域名后，展开网页底部**「进阶设置与专业选项」**，填入公网域名 `PUBLIC_BASE`，勾选**「开启网页访问密码保护」**并关闭自由接入即可安全跑在公网（同时支持切换为腾讯云 COS 备份）。
- **安装本地声纹 + Silero VAD 模型（可选，共约 35 MB）**：
  ```bash
  cd server
  node scripts/download-models.mjs --mirror
  ```
  下完重启服务即可在板子上双击 `BOOT` 录 15 秒声纹认清「我」和朋友，并开启更省钱的 Silero 人声静音拦截（支持长句超过 3.5 秒自动切分多人对话）。
- **命令行查当天记录与费用**：`cd server && node pull.mjs 今天`
- **Mac 无线话筒模式**：见 [`mac/README.md`](mac/README.md)
- **自行编译固件说明**：见 [`firmware/README.md`](firmware/README.md)

## 仓库目录结构

| 路径 | 作用 |
| --- | --- |
| `server/src/server.mjs` | HTTP / WebSocket 入口与一页式控制台 API |
| `server/src/config.mjs` `storage.mjs` | 零崩溃本地配置管理与本机 / COS 双存储抽象 |
| `server/src/asr.mjs` `transcriber.mjs` | 多引擎转写（阿里百炼实时流 / OpenAI 兼容 Whisper / 演示模式） |
| `server/src/agent.mjs` | 零依赖 MCP（Streamable HTTP）、REST API 与 Webhook 推送 |
| `server/src/dictate.mjs` `public/talk.html` | 网页与手机一键口述端 |
| `server/src/gate.mjs` `vad.mjs` | 静音底噪门限与 Silero VAD 人声拦截 |
| `server/src/speakers.mjs` `printsStore.mjs` | 本地 CAM++ 声纹识别与多说话人切分 |
| `server/src/daylog.mjs` `convs.mjs` | 按天归档 Markdown 与大模型自动起对话标题 |
| `firmware/voicelog/` | ESP32-S3 随身录音、无线话筒与 11 屏复古磁带 UI 源码 |
| `mac/voicelog-mic.py` | 局域网电脑无线话筒接收端 |
| `AGENTS.md` / `CLAUDE.md` | 写给 AI 编程助手的新手陪跑配置指南 |

---

## 开源协议与隐私声明

- 采用 **[Apache License 2.0](LICENSE)** 开源：欢迎个人复刻、二次开发，也欢迎硬件爱好者制作成品分享，但请勿冒用原作者品牌名进行官方宣传。
- **合规提醒**：本工具仅将语音流式转为文字并立即销毁原声；在会议或多人场合使用前，请务必遵守当地法律法规并提前告知在场人员。
