/**
 * Alignment of an imported file (e.g. a pitch-corrected bounce from a DAW) against the track's
 * current comp: cross-correlation of the two loudness envelopes (pitch correction keeps timing).
 */

function envelope(x: Float32Array, hop: number): Float32Array {
  const n = Math.floor(x.length / hop);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = i * hop; k < (i + 1) * hop; k++) s += x[k]! * x[k]!;
    out[i] = Math.sqrt(s / hop);
  }
  let mean = 0;
  for (const v of out) mean += v;
  mean /= n || 1;
  for (let i = 0; i < n; i++) out[i]! -= mean;
  return out;
}

/** Onset strength: rises of the log energy (attacks), which a held synth note and a sung note share. */
function onsets(x: Float32Array, hop: number): Float32Array {
  const n = Math.floor(x.length / hop);
  const e = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = i * hop; k < (i + 1) * hop; k++) s += x[k]! * x[k]!;
    e[i] = Math.log(Math.sqrt(s / hop) + 1e-4);
  }
  const out = new Float32Array(n);
  for (let i = 1; i < n; i++) out[i] = Math.max(0, e[i]! - e[i - 1]!);
  let mean = 0;
  for (const v of out) mean += v;
  mean /= n || 1;
  for (let i = 0; i < n; i++) out[i]! -= mean;
  return out;
}

function fft(re: Float64Array, im: Float64Array, inverse: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j]!, re[i]!];
      [im[i], im[j]] = [im[j]!, im[i]!];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((inverse ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const tr = re[b]! * cr - im[b]! * ci;
        const ti = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - tr;
        im[b] = im[a]! - ti;
        re[a] = re[a]! + tr;
        im[a] = im[a]! + ti;
        const nr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = nr;
      }
    }
  }
  if (inverse) for (let i = 0; i < n; i++) ((re[i] = re[i]! / n), (im[i] = im[i]! / n));
}

/** Best lag (in envelope hops) of `b` against `a` within ±maxLag, with a confidence (peak / second peak). */
function xcorr(
  a: Float32Array,
  b: Float32Array,
  maxLag: number,
): { lag: number; conf: number; score: number } {
  let n = 1;
  while (n < a.length + b.length) n <<= 1;
  const ar = new Float64Array(n);
  const ai = new Float64Array(n);
  const br = new Float64Array(n);
  const bi = new Float64Array(n);
  ar.set(a);
  br.set(b);
  fft(ar, ai, false);
  fft(br, bi, false);
  for (let i = 0; i < n; i++) {
    const r = ar[i]! * br[i]! + ai[i]! * bi[i]!;
    const im = ai[i]! * br[i]! - ar[i]! * bi[i]!;
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  // ar[k] = sum a[i+k] b[i]: b placed k hops later matches a
  let best = -Infinity;
  let lag = 0;
  const val = (k: number) => ar[(k + n) % n]!;
  for (let k = -maxLag; k <= maxLag; k++) if (val(k) > best) ((best = val(k)), (lag = k));
  let second = -Infinity;
  for (let k = -maxLag; k <= maxLag; k++)
    if (Math.abs(k - lag) > 20 && val(k) > second) second = val(k);
  let ea = 0;
  let eb = 0;
  for (const v of a) ea += v * v;
  for (const v of b) eb += v * v;
  return { lag, conf: second > 0 ? best / second : 10, score: best / Math.sqrt(ea * eb || 1) };
}

/**
 * Where `x` (assumed to start at project frame 0) best matches `ref` (project timeline from 0):
 * returns the start frame to give `x`, and how sure we are.
 */
export function alignTo(
  ref: Float32Array,
  x: Float32Array,
  rate: number,
  maxShiftS = 20,
  by: "level" | "onsets" = "level",
): { startFrame: number; score: number; conf: number } {
  const env = by === "onsets" ? onsets : envelope;
  const hop1 = Math.round(rate / 100); // 10 ms
  const c1 = xcorr(env(ref, hop1), env(x, hop1), Math.round(maxShiftS * 100));
  let start = c1.lag * hop1;
  // refine at 1 ms around the coarse lag
  const hop2 = Math.round(rate / 1000);
  const pad = 0.05 * rate;
  const a0 = Math.max(0, start);
  const len = Math.min(ref.length - a0, x.length + Math.min(0, start)) | 0;
  if (len > rate) {
    const ra = ref.subarray(a0, a0 + len);
    const xa = x.subarray(Math.max(0, -start), Math.max(0, -start) + len);
    const c2 = xcorr(envelope(ra, hop2), envelope(xa, hop2), Math.round((pad / rate) * 1000));
    start += c2.lag * hop2;
  }
  return { startFrame: start, score: c1.score, conf: c1.conf };
}

/**
 * Fine alignment near a position chosen by hand (drag, or "Déplacer"): only shifts of at most
 * `maxShiftS` around `guess` are tried, so a repetitive part cannot jump a whole bar.
 * `guess` = the take's current start frame on the project timeline (may be negative).
 */
export function alignNear(
  ref: Float32Array,
  x: Float32Array,
  guess: number,
  rate: number,
  maxShiftS: number,
  by: "level" | "onsets" = "level",
): { startFrame: number; score: number; conf: number } {
  // put x's guessed start at frame 0 of a ref slice, then search a small window around it
  const g = Math.round(guess);
  const r = g >= 0 ? ref.subarray(g) : ref;
  const xs = g >= 0 ? x : x.subarray(Math.min(x.length, -g));
  const al = alignTo(r, xs, rate, maxShiftS, by);
  return { ...al, startFrame: g >= 0 ? al.startFrame + g : al.startFrame + g };
}
