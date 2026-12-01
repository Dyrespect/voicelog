# 电脑无线话筒接收端（Mac / 局域网）

把 ESP32 随身录音板子切换成「无线领夹麦」（在板子上**连按两下音量 `+` 键**即可在「随身录音机」与「电脑话筒」之间切换）。同一 Wi-Fi 下无需配对，板子自动发现本程序，把 16 kHz Opus 声音低延迟送进虚拟麦克风（BlackHole 2ch），边走边跟电脑里的 AI 对话或语音输入。

## 安装依赖（macOS）

```bash
brew install opus
brew install --cask blackhole-2ch   # 装完后重启一次电脑
python3 -m venv .venv && source .venv/bin/activate
pip install sounddevice
```

## 运行

```bash
# 先自检 Opus 解码与局域网发现协议（不需要声卡）
python3 voicelog-mic.py --check

# 启动监听（在需要用的语音软件里把输入设备选为 BlackHole 2ch）
python3 voicelog-mic.py

# 可选：若希望板子连上时自动切系统输入、断开时切回本机麦克风，可通过参数指定本机麦克风名称
python3 voicelog-mic.py --home-input "MacBook Pro麦克风"
```

也可以用环境变量 `VOICELOG_HOME_INPUT` 指定断开后切回的麦克风名称；留空则只往 `BlackHole 2ch` 推流，不动系统默认输入设备。
