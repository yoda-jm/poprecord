// PopRecord recorder: copies the microphone (first channel) with the context frame of each block,
// so a take can be placed sample-exactly against what was playing. Posts batches of ~4096 frames.
class Recorder extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.buf = new Float32Array(4096);
    this.fill = 0;
    this.first = 0;
    this.peak = 0;
    this.port.onmessage = (e) => {
      if (e.data === "start") {
        this.on = true;
        this.fill = 0;
      } else if (e.data === "stop") {
        this.flush();
        this.on = false;
        this.port.postMessage({ type: "stopped" });
      }
    };
  }
  flush() {
    if (!this.fill) return;
    const data = this.buf.slice(0, this.fill);
    this.port.postMessage({ type: "data", frame: this.first, data }, [data.buffer]);
    this.fill = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let p = 0;
      for (let i = 0; i < ch.length; i++) {
        const a = Math.abs(ch[i]);
        if (a > p) p = a;
      }
      this.peak = Math.max(p, this.peak * 0.9);
      if (this.on) {
        if (this.fill === 0) this.first = currentFrame;
        if (this.fill + ch.length > this.buf.length) {
          this.flush();
          this.first = currentFrame;
        }
        this.buf.set(ch, this.fill);
        this.fill += ch.length;
      }
    }
    if ((currentFrame & 4095) < 128) this.port.postMessage({ type: "level", peak: this.peak });
    return true;
  }
}
registerProcessor("poprecord-recorder", Recorder);
