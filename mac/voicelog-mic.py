#!/usr/bin/env python3
"""随身录音的电脑话筒。

同一 Wi-Fi 里回答板子的发现包，把 16 kHz Opus 解出来，送进 BlackHole 2ch。
不改系统默认的输出设备。要用的软件里把输入选成 BlackHole 2ch。

依赖：brew install opus，以及本目录虚拟环境里的 sounddevice。
虚拟麦克风：brew install --cask blackhole-2ch，装完要重启一次。
"""

from __future__ import annotations

import argparse
import array
import math
import os
import select
import signal
import socket
import struct
import subprocess
import sys
import threading
import time
from ctypes import (
    CDLL,
    POINTER,
    byref,
    c_char_p,
    c_int,
    c_int16,
    c_int32,
    c_void_p,
)

DISC_PORT = 19720
TCP_PORT = 19721
HOME_INPUT = os.environ.get("VOICELOG_HOME_INPUT", "")
AWAY_SEC = 8
FRAME = 960  # 60 ms at 16 kHz
MAX_FRAME = 400
OPUS_APPLICATION_AUDIO = 2049


def find_opus():
    candidates = [
        os.environ.get("VOICELOG_OPUS", ""),
        "/opt/homebrew/opt/opus/lib/libopus.dylib",
        "/usr/local/opt/opus/lib/libopus.dylib",
    ]
    for path in candidates:
        if path and os.path.exists(path):
            return path
    sys.exit("找不到 libopus。先运行：brew install opus")


def load_opus():
    lib = CDLL(find_opus())
    lib.opus_decoder_create.restype = c_void_p
    lib.opus_decoder_create.argtypes = [c_int32, c_int, POINTER(c_int)]
    lib.opus_decode.restype = c_int
    lib.opus_decode.argtypes = [c_void_p, c_char_p, c_int32, POINTER(c_int16), c_int, c_int]
    lib.opus_encoder_create.restype = c_void_p
    lib.opus_encoder_create.argtypes = [c_int32, c_int, c_int, POINTER(c_int)]
    lib.opus_encode.restype = c_int
    lib.opus_encode.argtypes = [c_void_p, POINTER(c_int16), c_int, c_char_p, c_int32]
    lib.opus_decoder_destroy.argtypes = [c_void_p]
    lib.opus_encoder_destroy.argtypes = [c_void_p]
    return lib


OPUS = load_opus()


class Decoder:
    def __init__(self):
        err = c_int()
        self.dec = OPUS.opus_decoder_create(16000, 1, byref(err))
        if not self.dec or err.value != 0:
            raise RuntimeError(f"opus decoder {err.value}")
        self.pcm = (c_int16 * FRAME)()

    def decode(self, packet: bytes) -> array.array:
        n = OPUS.opus_decode(self.dec, packet, len(packet), self.pcm, FRAME, 0)
        if n < 0:
            return array.array("h")
        return array.array("h", self.pcm[:n])


def host_name() -> str:
    name = ""
    try:
        name = subprocess.check_output(["scutil", "--get", "LocalHostName"], text=True).strip()
    except (OSError, subprocess.CalledProcessError):
        name = socket.gethostname().split(".")[0]
    cleaned = "".join(ch if 32 <= ord(ch) < 127 else "-" for ch in name)
    return (cleaned or "Mac")[:32]


def reply_bytes(tcp_port: int, name: str) -> bytes:
    raw = name.encode("ascii")[:32]
    return b"VLA1" + struct.pack("!HB", tcp_port, len(raw)) + raw


def expand(samples: array.array, src_rate: int, dst_rate: int) -> bytes:
    """16 kHz 单声道变成目标采样率的立体声 s16le。两个声道写同一个样点。"""
    if len(samples) == 0:
        return b""
    out_n = max(1, int(round(len(samples) * dst_rate / src_rate)))
    out = bytearray(out_n * 4)
    last = len(samples) - 1
    for i in range(out_n):
        pos = i * src_rate / dst_rate
        j = int(pos)
        if j >= last:
            s = samples[last]
        else:
            frac = pos - j
            s = int(samples[j] * (1 - frac) + samples[j + 1] * frac)
        if s > 32767:
            s = 32767
        elif s < -32768:
            s = -32768
        struct.pack_into("<hh", out, i * 4, s, s)
    return out


class Player:
    def __init__(self, device_name: str):
        import sounddevice as sd

        self.sd = sd
        devices = sd.query_devices()
        index = None
        rate = 48000
        for i, dev in enumerate(devices):
            if dev["max_output_channels"] < 2:
                continue
            if device_name.lower() in dev["name"].lower():
                index = i
                rate = int(dev["default_samplerate"])
                break
        if index is None:
            names = [d["name"] for d in devices if d["max_output_channels"] > 0]
            raise SystemExit(
                "没有找到 BlackHole。先安装并重启：\n"
                "  brew install --cask blackhole-2ch\n"
                "现在能输出的设备：\n  " + "\n  ".join(names)
            )
        self.rate = rate
        self.lock = threading.Lock()
        self.buf = bytearray()
        self.max_bytes = int(rate * 4 * 0.30)
        self.keep_bytes = int(rate * 4 * 0.12)
        self.stream = sd.RawOutputStream(
            samplerate=rate,
            channels=2,
            dtype="int16",
            device=index,
            blocksize=int(rate / 50),
            callback=self._callback,
        )
        self.stream.start()
        print(f"送进 {devices[index]['name']}，{rate} Hz，不改系统输出", flush=True)

    def _callback(self, outdata, frames, time_info, status):
        need = frames * 4
        with self.lock:
            if len(self.buf) >= need:
                outdata[:] = self.buf[:need]
                del self.buf[:need]
            else:
                outdata[:] = b"\x00" * need

    def write(self, samples: array.array):
        chunk = expand(samples, 16000, self.rate)
        with self.lock:
            self.buf += chunk
            if len(self.buf) > self.max_bytes:
                del self.buf[: len(self.buf) - self.keep_bytes]

    def close(self):
        self.stream.stop()
        self.stream.close()


def set_system_input(device_name: str) -> None:
    setter = os.path.join(os.path.dirname(os.path.abspath(__file__)), "set-input")
    if not os.path.exists(setter):
        print(f"没法改系统输入，缺少 {setter}", flush=True)
        return
    result = subprocess.run([setter, device_name], text=True, capture_output=True)
    if result.returncode != 0:
        print(result.stderr.strip() or f"系统输入没改成 {device_name}", flush=True)
        return
    print(f"系统输入：{device_name}", flush=True)


def serve(name: str, player, stop: threading.Event, udp_port: int, tcp_port: int, got_audio, on_ready=None, on_link=None):
    udp = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    udp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    udp.bind(("0.0.0.0", udp_port))
    udp.setblocking(False)
    tcp = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    tcp.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    tcp.bind(("0.0.0.0", tcp_port))
    tcp.listen(1)
    tcp.setblocking(False)
    if udp_port == 0 or tcp_port == 0:
        udp_port = udp.getsockname()[1]
        tcp_port = tcp.getsockname()[1]
    print(f"在听 {name}。发现端口 {udp_port}，声音端口 {tcp_port}", flush=True)
    if on_ready is not None:
        on_ready(udp_port, tcp_port)
    client = None
    pending = b""
    dec = Decoder()
    frames = 0
    # 只有真正收到声音才占系统麦克风。声音停够 8 秒就交回去，光连着不算。
    # 开场若一直没声音，也交回去一次，避免上次停在 BlackHole 上。
    holding = False
    last_audio = None
    started = time.time()
    cleared_idle = on_link is None
    while not stop.is_set():
        now = time.time()
        if on_link is not None and not holding and not cleared_idle and now - started >= AWAY_SEC:
            cleared_idle = True
            on_link(False)
        if holding and last_audio is not None and now - last_audio >= AWAY_SEC:
            holding = False
            last_audio = None
            on_link(False)
        watch = [udp, tcp] + ([client] if client is not None else [])
        readable, _, _ = select.select(watch, [], [], 0.2)
        if udp in readable:
            try:
                data, addr = udp.recvfrom(64)
            except BlockingIOError:
                data = b""
                addr = None
            if data.startswith(b"VLQ1") and addr is not None:
                udp.sendto(reply_bytes(tcp_port, name), addr)
        if tcp in readable:
            conn, addr = tcp.accept()
            conn.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            conn.setblocking(False)
            if client is not None:
                client.close()
            client = conn
            pending = b""
            print(f"板子连上 {addr[0]}", flush=True)
        if client is not None and client in readable:
            try:
                chunk = client.recv(4096)
            except BlockingIOError:
                chunk = b""
            if not chunk:
                print("板子断开", flush=True)
                client.close()
                client = None
                pending = b""
                continue
            pending += chunk
            while len(pending) >= 2:
                n = struct.unpack("!H", pending[:2])[0]
                if n == 0 or n > MAX_FRAME:
                    print("帧长度不对，断开", flush=True)
                    client.close()
                    client = None
                    pending = b""
                    break
                if len(pending) < 2 + n:
                    break
                packet = pending[2 : 2 + n]
                pending = pending[2 + n :]
                samples = dec.decode(packet)
                if len(samples) == 0:
                    continue
                last_audio = time.time()
                cleared_idle = True
                if on_link is not None and not holding:
                    holding = True
                    on_link(True)
                if player is not None:
                    player.write(samples)
                if got_audio is not None:
                    got_audio(samples)
                frames += 1
                if frames == 1 or frames % 50 == 0:
                    print(f"已收 {frames} 帧", flush=True)
    if client is not None:
        client.close()
    tcp.close()
    udp.close()
    return udp_port, tcp_port


def encode_tone() -> bytes:
    err = c_int()
    enc = OPUS.opus_encoder_create(16000, 1, OPUS_APPLICATION_AUDIO, byref(err))
    if not enc or err.value != 0:
        raise RuntimeError(f"opus encoder {err.value}")
    pcm = (c_int16 * FRAME)()
    for i in range(FRAME):
        pcm[i] = int(8000 * math.sin(2 * math.pi * 440 * i / 16000))
    packet = (ctypes_create_packet())
    n = OPUS.opus_encode(enc, pcm, FRAME, packet, 200)
    OPUS.opus_encoder_destroy(enc)
    if n < 1:
        raise RuntimeError(f"opus encode {n}")
    return bytes(packet[:n])


def ctypes_create_packet():
    from ctypes import create_string_buffer

    return create_string_buffer(200)


def rms(samples: array.array) -> float:
    if not samples:
        return 0.0
    acc = 0
    for s in samples:
        acc += s * s
    return math.sqrt(acc / len(samples))


def check() -> None:
    import time

    packet = encode_tone()
    direct = Decoder().decode(packet)
    level = rms(direct)
    if level < 2000:
        raise SystemExit(f"解码后的音量不对：{level:.0f}")

    ready = threading.Event()
    ports = {}
    stop = threading.Event()
    got = []

    def take(samples):
        got.extend(samples)

    def on_ready(udp_port, tcp_port):
        ports["udp"] = udp_port
        ports["tcp"] = tcp_port
        ready.set()

    thread = threading.Thread(
        target=serve, args=("check", None, stop, 0, 0, take), kwargs={"on_ready": on_ready}, daemon=True
    )
    thread.start()
    if not ready.wait(2):
        stop.set()
        raise SystemExit("接收线程没起来")
    sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    sock.settimeout(1)
    sock.sendto(b"VLQ1", ("127.0.0.1", ports["udp"]))
    try:
        data, _ = sock.recvfrom(64)
    except OSError as exc:
        stop.set()
        raise SystemExit(f"发现包没有回应：{exc}") from exc
    finally:
        sock.close()
    last = data
    port = struct.unpack("!H", last[4:6])[0]
    name_len = last[6]
    name = last[7 : 7 + name_len].decode("ascii")
    if name != "check" or port != ports["tcp"]:
        stop.set()
        raise SystemExit(f"回应不对：{name} {port}")
    client = socket.create_connection(("127.0.0.1", port), timeout=2)
    client.sendall(struct.pack("!H", len(packet)) + packet)
    deadline = time.time() + 2
    while time.time() < deadline and len(got) < FRAME // 2:
        time.sleep(0.02)
    client.close()
    stop.set()
    thread.join(timeout=2)
    level = rms(array.array("h", got[:FRAME]))
    if level < 2000:
        raise SystemExit(f"从套接字解出来的音量不对：{level:.0f}")
    print(f"自检通过，音量 {level:.0f}")


def main():
    parser = argparse.ArgumentParser(description="接收随身录音板子的话筒声音，送进 BlackHole")
    parser.add_argument("--check", action="store_true", help="不打开声卡，只检查解码和发现")
    parser.add_argument("--device", default="BlackHole 2ch", help="要送进去的虚拟声卡输出设备")
    parser.add_argument("--home-input", default=HOME_INPUT, help="板子断开后自动切回的默认麦克风名称（留空则不自动切换系统输入）")
    args = parser.parse_args()
    if args.check:
        check()
        return
    player = None
    try:
        player = Player(args.device)
    except SystemExit as exc:
        print(exc, file=sys.stderr)
        print("先接着听板子。声音先丢掉，装好 BlackHole 并重启电脑后再开一次本程序。", flush=True)
    except Exception as exc:
        print(f"声卡没打开：{exc}", file=sys.stderr)
        print("先接着听板子。声音先丢掉，装好 BlackHole 并重启电脑后再开一次本程序。", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda _sig, _frame: stop.set())

    def on_link(up: bool) -> None:
        if args.home_input:
            set_system_input(args.device if up else args.home_input)

    try:
        serve(host_name(), player, stop, DISC_PORT, TCP_PORT, None, on_link=on_link)
    except KeyboardInterrupt:
        stop.set()
    finally:
        if args.home_input:
            set_system_input(args.home_input)
        if player is not None:
            player.close()


if __name__ == "__main__":
    main()
