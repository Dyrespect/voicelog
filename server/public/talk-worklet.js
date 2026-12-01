// 话筒 → 16kHz 单声道 16 位 PCM，每 100ms（1600 个采样）交给页面一次。
// 浏览器的采样率一般是 48k / 44.1k：每个输出采样取对应那一小段输入的平均（顺带滤掉高频）。
class Pcm16k extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.acc = 0;
    this.n = 0;
    this.pos = 0;
    this.out = new Int16Array(1600);
    this.o = 0;
    this.peak = 0;
    this.port.onmessage = (e) => {
      if (e.data === 'flush') this.flush();
    };
  }

  flush() {
    if (!this.o) return;
    const part = this.out.slice(0, this.o);
    this.port.postMessage({ pcm: part.buffer, peak: this.peak }, [part.buffer]);
    this.o = 0;
    this.peak = 0;
  }

  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i += 1) {
      this.acc += ch[i];
      this.n += 1;
      this.pos += 1;
      if (this.pos < this.ratio) continue;
      this.pos -= this.ratio;
      let v = this.acc / this.n;
      this.acc = 0;
      this.n = 0;
      if (v > 1) v = 1;
      else if (v < -1) v = -1;
      const a = v < 0 ? -v : v;
      if (a > this.peak) this.peak = a;
      this.out[this.o] = v < 0 ? v * 0x8000 : v * 0x7fff;
      this.o += 1;
      if (this.o === 1600) {
        const full = this.out;
        this.port.postMessage({ pcm: full.buffer, peak: this.peak }, [full.buffer]);
        this.out = new Int16Array(1600);
        this.o = 0;
        this.peak = 0;
      }
    }
    return true;
  }
}

registerProcessor('pcm16k', Pcm16k);
