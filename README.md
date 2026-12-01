<p align="center">
  <img src="logo.png" width="220" alt="随身录音 VoiceLog">
</p>

# 随身录音（VoiceLog）

**65 元开源 ESP32 复古磁带机 + 网页一键口述 + 电脑无线话筒 —— 打开网页填 1 个 API Key 就能用，不绑会员、不存原声。**

<p align="center">
  <img src="screens/recording.png" width="300" alt="录音中：顶上 REC，复古磁带，今天录了多久，底下实时滚动字幕">
</p>

---

## 🤖 完全不懂代码？把仓库丢给你的 AI 一句话搞定

下载或克隆本仓库后，直接把文件夹拖进 **Claude Code / Cursor / Trae / Antigravity / Codex**，发送下面这一句话即可：

> **`请先阅读本项目的 AGENTS.md，把我当成完全不懂代码的新手，一步一步帮我把随身录音在电脑上跑起来、配好语音 API，并教我连上 ESP32 板子。`**

仓库内已写好完整的 AI 陪跑指引（[`AGENTS.md`](AGENTS.md)），你的 AI 会自动检查环境、起好服务、打开配置网页并帮你测通接口。

---

## 自己动手：三步上手（本机电脑 2 分钟跑通，不用云服务器）

### 第 1 步：启动（只要装了 Node.js ≥ 22，不用写 `.env`）

```bash
git clone https://github.com/Dyrespect/voicelog.git
cd voicelog/server
npm install
npm start
```

启动后直接用浏览器打开：**`http://127.0.0.1:8796`**（本机运行**免登录密码**，直接进一页式引导界面）。

### 第 2 步：在网页里填 1 个 Key，立刻开口试一句

- **最省心推荐**：选「阿里百炼」，粘贴 1 把 `sk-` 开头的 API Key，点**「保存并测一下通不通」**——语音转文字（约 0.86 元/小时开口说话，安静不计费）和自动起对话标题就一次全配齐了。
- **想完全本地免费跑**：切到「本地 Whisper / 其他接口」，填入你的 `Base URL`（支持 Faster-Whisper / Whisper.cpp / FunASR / 硅基流动 / OpenAI）。
- 填好后直接往下滑到**第 2 步**，点红色大按钮就能当场开口试一句（说完自动复制，平时也能当微信/AI 的免按住口述器用）。

### 第 3 步：连上 65 元 ESP32 小磁带机（可选，像小智一样简单）

买一块现成焊好组装好的**正辰 1.54 寸 WiFi 方屏（ESP32-S3，16MB Flash，8MB PSRAM，约 60–70 元）**：

1. **网页 30 秒刷入通用安装包**（免装任何开发软件）：用数据线连上电脑，Chrome 打开 [ESP 网页刷机工具](https://espressif.github.io/esptool-js/)，选择 Release 里的通用固件 **`voicelog-zhengchen-1.54-merged.bin`**，烧录地址填 **`0x0`**，点击刷入。
2. **手机配网填一行地址**：长按板子 `BOOT` 键进热点 → 手机连热点后浏览器打开 `192.168.4.1` → 点顶部**「高级选项」** → 把电脑网页第 3 步里高亮的局域网地址（`http://<你的IP>:8796/xiaozhi/ota/`）粘进 **Custom OTA URL** 保存重启。
3. **开机自动连上线**：本机默认免白名单直连，板子重启后直接开始录音，文字自动保存在你电脑的 `server/data/logs/` 里。

> 按键说明：单击 `BOOT` 开始/停止录音 · 双击 `BOOT` 进声纹名单 · 长按 `BOOT` 进配网 · 连按两下音量 `+` 切换「局域网电脑无线话筒」（配合 [`mac/README.md`](mac/README.md)）。

### 第 4 步：接上你的 AI Agent（内置 MCP · REST · Webhook）

从硬件录音到手机网页口述，所有文字都直接对你的 AI 开放，**出门随口说完，回来让 Agent 直接读着干活**：

- **标准 MCP 接口（推荐）**：直接填入 **`http://127.0.0.1:8796/mcp`**（支持 Claude Code / Cursor / Antigravity / Dify / OpenClaw，网页第 4 步提供一键复制 JSON 配置），内置 5 个工具：`voicelog_get_latest_dictation`（拉最新口述）、`voicelog_get_day`（拉某天对话稿）、`voicelog_list_days`、`voicelog_search`（全文搜索）、`voicelog_status`。
- **极简 REST API**：`GET /api/v1/latest`（拉最新口述与硬件句子）、`GET /api/v1/search?q=关键词`（跨日检索），适合 iOS 快捷指令或自定义脚本。
- **事件 Webhook 推送**：在网页第 4 步填入任意回调 URL，每次口述结束（`dictation.done`）或硬件完成一段对话（`conversation.titled`）自动 POST JSON 触发你的工作流或机器人。

---

## 进阶：出门带着随身录（Docker 服务器部署）& 本地声纹模型

- **放到自己的云服务器（出门连随身 Wi-Fi 也能录）**：
  ```bash
  docker compose up -d --build
  ```
  配好 HTTPS 域名后，在网页底部展开**「进阶设置与专业选项」**，填入公网域名并勾选**「开启网页访问密码保护」**即可安全使用。
- **开启本地声纹认人 + Silero 静音省钱拦截（可选，约 35 MB）**：
  ```bash
  cd server
  node scripts/download-models.mjs --mirror
  ```
  下载完重启服务即可在板子上双击 `BOOT` 录 15 秒声纹认清「我」和朋友，全部算力在你自己的机器上跑，不上传声音。

---

## 复古磁带 11 屏预览

240×240 黑底，平时用电池约 1 分钟自动熄屏省电（实测满电熄屏连续录音约 6 小时 35 分，无网自带约 25 分钟缓存自动补传）。用浏览器打开 [`design/各状态屏_初稿.html`](design/各状态屏_初稿.html) 可交互预览全部界面。

<table>
<tr>
<td width="33%" align="center" valign="top"><b>开机</b><br><img src="screens/boot.png" width="180" alt="开机"></td>
<td width="33%" align="center" valign="top"><b>录音中</b><br><img src="screens/recording.png" width="180" alt="录音中"></td>
<td width="33%" align="center" valign="top"><b>断网攒录</b><br><img src="screens/offline.png" width="180" alt="没网"></td>
</tr>
<tr>
<td width="33%" align="center" valign="top"><b>声纹名单</b><br><img src="screens/people.png" width="180" alt="声纹名单"></td>
<td width="33%" align="center" valign="top"><b>录声纹</b><br><img src="screens/enroll.png" width="180" alt="录声纹"></td>
<td width="33%" align="center" valign="top"><b>配网设置</b><br><img src="screens/setup.png" width="180" alt="联网设置"></td>
</tr>
</table>

---

## 开源协议与隐私说明

- 采用 **[Apache License 2.0](LICENSE)** 开源：欢迎个人复刻、二次开发，也欢迎硬件爱好者制作成品分享，但请勿冒用原作者品牌名进行官方宣传。
- **隐私设计**：音频仅在内存中流式转写后立即销毁，只保留文本记录；在会议或多人场合使用前，请遵守当地法规并提前告知对方。
