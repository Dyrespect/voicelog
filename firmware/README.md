# ESP32 板子固件与屏幕画面

本目录包含面向 [xiaozhi-esp32](https://github.com/78/xiaozhi-esp32) 的随身录音模式源码（`voicelog/`），含：

- `voicelog.cc / voicelog.h`：开机即录、PSRAM 断网队列（约 25 分钟）、熄屏省电分批上传、低电先传完再深睡、按键交互
- `voicelog_mic.cc`：同一局域网无线话筒模式（连按两下音量 `+` 键切换，对接 `mac/voicelog-mic.py`）
- `voicelog_screen.cc / voicelog_screen.h` & `ui/`：240×240 复古磁带机 11 屏界面与像素素材

## 如何连上你自己的电脑或服务器（无需改代码）

这套固件不绑定任何官方服务器，支持两种方式指向你的后台：

1. **推荐（配网页面直接填）**：
   长按板子 `BOOT` 键进入配网热点 → 手机连上热点后打开 `192.168.4.1` → 在高级设置中的 **Custom OTA URL** 填入管理后台「设备与硬件」页面展示的地址：
   - **连自己电脑局域网**：`http://<你电脑的局域网IP>:8796/xiaozhi/ota/`
   - **连自己的云服务器**：`https://<你的域名>/xiaozhi/ota/`（如果 Nginx 挂在子路径，带上对应前缀）
   保存重启后，板子会向后台请求接入；到后台「设备与硬件」点击**「允许接入」**即可上线。

2. **自行编译固件时设定默认地址**：
   将 `firmware/voicelog/` 放入 `xiaozhi-esp32/main/voicelog/`，开启 `CONFIG_VOICELOG_MODE`，在 `menuconfig` 或板级配置中将 `CONFIG_OTA_URL` 设为你自己的 OTA 地址即可编译。目前已验证并内置适配的两款板型：
   - **正辰 1.54 寸 WiFi 方屏**（`zhengchen/1.54tft-wifi`，ESP32-S3 16MB Flash / 8MB PSRAM）
   - **Spotpear 小木马 1.54 寸**（`firmware/boards/spotpear/sp-esp32-s3-1.54-muma/`，支持非触摸 `-a` 版，单 `BOOT` 键单击亮屏/开关录音、双击 15 秒录声纹、三击切换电脑无线话筒、长按配网）

## 屏幕设计稿

静态与动态预览稿在 `design/录音中一屏_定稿.html` 和 `design/各状态屏_初稿.html`，直接用浏览器打开即可查看全部状态。
