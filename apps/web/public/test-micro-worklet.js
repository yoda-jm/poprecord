// Mic test page: copies the raw microphone (first channel) with the context frame of each block,
// so a missing block (a dropout inside the browser) shows as a frame jump.
class RawRec extends AudioWorkletProcessor {
  constructor() {
    super();
    this.on = false;
    this.port.onmessage = (e) => {
      this.on = e.data === "start";
      if (!this.on) this.port.postMessage({ type: "stopped" });
    };
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      let p = 0;
      for (let i = 0; i < ch.length; i++) p = Math.max(p, Math.abs(ch[i]));
      if (this.on) this.port.postMessage({ type: "data", frame: currentFrame, data: ch.slice() });
      if ((currentFrame & 2047) < 128) this.port.postMessage({ type: "level", peak: p });
    } else if (this.on) this.port.postMessage({ type: "empty", frame: currentFrame });
    return true;
  }
}
registerProcessor("raw-rec", RawRec);
