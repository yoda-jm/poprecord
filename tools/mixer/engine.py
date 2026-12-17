"""Main-mix engine: validated versions (full-timeline mono WAVs pulled by `poprecord.py pull`) -> mixed stereo WAVs.

The song-specific part is a config module (kept with the song, outside this repo) defining CONFIG (see
specs/04-mixer.md and the example in tools/mixer/example_config.py). Run:

    python -I tools/mixer/mix.py CONFIG.py PULL_DIR OUT_DIR

Chain per track: spectral denoise (optional; noise profile = quiet frames of the track itself), expander,
high-pass + RBJ EQ, Calf de-esser + compressor, consonant limiter, level, pan. Per section (e.g. a calm verse
and a "wall of sound" chorus): sends to a short room and a medium hall (convolution with synthetic IRs), a
ping-pong delay on the section's lead with throw automation, optional ADT doubles, parallel crushed +
saturated bus, reverse-reverb swell, mid/side width. Bus: partial EQ match to a reference, Calf glue
compressor, Calf multiband compressor, Calf limiter; the drive and each section's level are iterated to
the section loudness targets. Needs ffmpeg with the LV2 filter and the Calf plugins.
"""
import json, os, subprocess
import numpy as np, soundfile as sf
from scipy import signal
from scipy.ndimage import uniform_filter1d, maximum_filter1d

CALF = 'http\\\\://calf.sourceforge.net/plugins/'


class Engine:
    def __init__(self, sr, frames, say=print):
        self.sr, self.N, self.say = sr, frames, say

    # ---------- basics ----------
    def db(self, v):
        return 10 ** (v / 20)

    def load(self, path, mono=True):
        import librosa
        y, _ = librosa.load(path, sr=self.sr, mono=mono, res_type='soxr_hq')
        return y

    def fit(self, y):
        out = np.zeros(self.N); n = min(self.N, len(y)); out[:n] = y[:n]; return out

    def rbj(self, kind, f0, g, q=.707):
        sr = self.sr; A = 10 ** (g / 40); w = 2 * np.pi * f0 / sr; c, s = np.cos(w), np.sin(w)
        if kind == 'peak':
            al = s / (2 * q); b = [1 + al * A, -2 * c, 1 - al * A]; a = [1 + al / A, -2 * c, 1 - al / A]
        else:
            al = s / 2 * np.sqrt(2); sA = 2 * np.sqrt(A) * al; sg = 1 if kind == 'hshelf' else -1
            b = [A * ((A + 1) + sg * (A - 1) * c + sA), -2 * sg * A * ((A - 1) + sg * (A + 1) * c), A * ((A + 1) + sg * (A - 1) * c - sA)]
            a = [(A + 1) - sg * (A - 1) * c + sA, 2 * sg * ((A - 1) - sg * (A + 1) * c), (A + 1) - sg * (A - 1) * c - sA]
        return signal.tf2sos(np.array(b) / a[0], np.array(a) / a[0])

    def hp(self, x, f, order=4):
        return signal.sosfilt(signal.butter(order, f, 'highpass', fs=self.sr, output='sos'), x, axis=0)

    def lp(self, x, f, order=2):
        return signal.sosfilt(signal.butter(order, f, 'lowpass', fs=self.sr, output='sos'), x, axis=0)

    def env_db(self, x, win=.01):
        h = int(win * self.sr); e = np.sqrt(np.maximum(uniform_filter1d(x ** 2, h), 0)); return 20 * np.log10(e + 1e-9)

    def active_rms_db(self, x, rel=30):
        e = self.env_db(x); return 10 * np.log10(np.mean(10 ** (e[e > e.max() - rel] / 10)))

    def ramp(self, points):
        """piecewise-linear gain (linear units) over the timeline from [(t, gain), ...]"""
        t = np.arange(self.N) / self.sr; ts, gs = zip(*points); return np.interp(t, ts, gs)

    def ramp_db(self, points, off=None):
        """same with gains in dB; `off` (None) = silence"""
        return self.ramp([(t, 0 if g is None else self.db(g)) for t, g in points])

    def win(self, a, b):
        return slice(int(a * self.sr), int(b * self.sr))

    # ---------- per track ----------
    def denoise(self, y, amount=1.5, floor=.25, quantile=10):
        """spectral gate; noise profile = a low quantile of each bin over the track's non-silent frames"""
        import librosa
        X = librosa.stft(y, n_fft=2048, hop_length=512); M = np.abs(X)
        live = M.sum(0) > 1e-6
        if live.sum() < 20:
            return y
        Nm = np.percentile(M[:, live], quantile, axis=1)[:, None]
        g = np.clip(1 - amount * Nm / (M + 1e-12), floor, 1)
        g = signal.convolve2d(g, np.ones((3, 3)) / 9, mode='same', boundary='symm')
        return librosa.istft(g * X, hop_length=512, length=len(y))

    def expander(self, x, below=42, rng=15, look=.015, hold=.12, rel=.15):
        sr = self.sr; e = self.env_db(x, .01); thr = e.max() - below
        opened = maximum_filter1d((e >= thr).astype(float), int(hold * sr)) > 0
        tgt = np.roll(np.where(opened, 0.0, -rng), -int(look * sr))
        a = np.exp(-1 / (rel * sr)); g = signal.lfilter([1 - a], [1, -a], tgt)
        return x * 10 ** (np.minimum(g, 0) / 20)

    def ffmpeg(self, x, filt, ch_out):
        r = subprocess.run(['ffmpeg', '-v', 'error', '-f', 'f32le', '-ar', str(self.sr), '-ac', str(x.shape[1]), '-i', '-', '-af', filt,
                            '-f', 'f32le', '-ac', str(ch_out), '-'], input=x.astype(np.float32).tobytes(), capture_output=True)
        if r.returncode:
            raise SystemExit(r.stderr.decode())
        y = np.frombuffer(r.stdout, np.float32).reshape(-1, ch_out).astype(np.float64)
        return np.pad(y, ((0, max(0, len(x) - len(y))), (0, 0)))[:len(x)]

    def dynamics(self, x, ds):
        """Calf de-esser + compressor, back to -20 dBFS active RMS, then a fast Calf limiter at -10 dBFS (consonants)"""
        f = (f"aformat=channel_layouts=stereo,"
             f"lv2=p={CALF}Deesser:c=mode=1|detection=0|threshold=0.08|ratio=4|laxity=15|f1_freq={ds[0]}|f2_freq={ds[1]}|f2_level=4|f2_q=1,"
             f"lv2=p={CALF}Compressor:c=threshold=0.063|ratio=3|attack=10|release=120|knee=2.8|detection=0|makeup=1,pan=mono|c0=c0")
        x = self.ffmpeg(x[:, None], f, 1)[:, 0]
        x = x * 10 ** ((-20 - self.active_rms_db(x)) / 20)
        f = (f"aformat=channel_layouts=stereo,lv2=p={CALF}Limiter:c=limit=0.3162|attack=1|release=30|asc=1|asc_coeff=0.5|oversampling=4|auto_level=0,"
             f"pan=mono|c0=c0")
        return self.ffmpeg(x[:, None], f, 1)[:, 0]

    def lufs(self, x):
        r = subprocess.run(['ffmpeg', '-v', 'info', '-f', 'f32le', '-ar', str(self.sr), '-ac', '2', '-i', '-', '-af', 'ebur128=peak=true',
                            '-f', 'null', '-'], input=x.astype(np.float32).tobytes(), capture_output=True)
        s = r.stderr.decode().split('Summary:')[-1]
        return float(s.split('I:')[1].split('LUFS')[0]), float(s.split('Peak:')[1].split('dBFS')[0])

    # ---------- space ----------
    def make_ir(self, rts, pre, length, seed):
        sr = self.sr; rng = np.random.default_rng(seed); L = int(length * sr); t = np.arange(L) / sr
        edges = [(None, 250), (250, 2000), (2000, 6000), (6000, None)]
        ir = np.zeros((L + int(pre * sr), 2))
        for ch in range(2):
            n = rng.standard_normal(L); acc = np.zeros(L)
            for (lo, hi), rt in zip(edges, rts):
                sos = (signal.butter(4, hi, 'lowpass', fs=sr, output='sos') if lo is None else
                       signal.butter(4, lo, 'highpass', fs=sr, output='sos') if hi is None else
                       signal.butter(4, [lo, hi], 'bandpass', fs=sr, output='sos'))
                acc += signal.sosfilt(sos, n) * np.exp(-6.91 * t / rt)
            acc *= 1 - np.exp(-t / .015)
            for k in range(8):
                i = int(rng.uniform(.002, .045) * sr); acc[i] += rng.choice([-1, 1]) * rng.uniform(.3, 1) * np.exp(-i / sr / .05) * 3 * acc.std()
            ir[int(pre * sr):, ch] = acc
        return ir / np.sqrt((ir ** 2).sum(0)).mean()

    def reverb(self, send, ir, hp_f, lp_f):
        w = np.stack([signal.fftconvolve(send, ir[:, c])[:self.N] for c in range(2)], 1)
        return self.lp(self.hp(w, hp_f, 2), lp_f, 2)

    def pingpong(self, send, d, fb, n=7):
        x = self.lp(self.hp(send, 300, 2), 5000, 2); out = np.zeros((self.N, 2))
        for k in range(1, n + 1):
            x = self.lp(x, 6000, 1); s = int(round(k * d * self.sr))
            if s >= self.N:
                break
            out[s:, (k - 1) % 2] += fb ** (k - 1) * x[:self.N - s]
        return out

    def pan2(self, x, p):
        th = (p + 1) * np.pi / 4; return np.stack([x * np.cos(th), x * np.sin(th)], 1) * np.sqrt(2)

    def adt(self, x, ms, seed, depth=1.8):
        """artificial double: the track through a slowly wandering delay (ms +- depth), darker"""
        sr = self.sr; rng = np.random.default_rng(seed); t = np.arange(self.N) / sr; ph = rng.uniform(0, 2 * np.pi, 2); rate = .23 + .05 * seed
        d = (ms + depth * (.7 * np.sin(2 * np.pi * rate * t + ph[0]) + .3 * np.sin(2 * np.pi * rate * 2.7 * t + ph[1]))) / 1000
        return self.lp(self.hp(np.interp(t - d, t, x, left=0, right=0), 160, 2), 8000, 2)

    def width(self, x, w):
        m, s = (x[:, 0] + x[:, 1]) / 2, (x[:, 0] - x[:, 1]) / 2 * w; return np.stack([m + s, m - s], 1)

    def align(self, ref, y, win, max_ms=12):
        a, b = ref.mean(1)[win], y.mean(1)[win]
        lag = max(range(0, int(max_ms / 1000 * self.sr)), key=lambda k: np.dot(a[:len(a) - k], b[k:]))
        return np.roll(y, -lag, axis=0), lag

    def crush(self, x, win):
        rms = lambda z: 20 * np.log10(np.sqrt(np.mean(z[win] ** 2)) + 1e-12)
        y = self.ffmpeg(x * self.db(-14 - rms(x)), f"lv2=p={CALF}Compressor:c=threshold={self.db(-28):.4f}|ratio=10|attack=2|release=60|knee=2|stereo_link=0|makeup=1", 2)
        gr = rms(y) + 14
        y = self.ffmpeg(y * self.db(-14 - rms(y)), f"lv2=p={CALF}Saturator:c=drive=4|mix=1|level_in=1|level_out=1", 2)
        y, lag = self.align(x, self.hp(y, 150, 2), win)
        return y * self.db(rms(x) - rms(y)), gr, lag

    def swell(self, x, ir, a, b, start, end):
        sr = self.sr; s = x[int(a * sr):int(b * sr)].copy(); fo = int(.15 * sr); s[-fo:] *= np.linspace(1, 0, fo)
        r = np.stack([signal.fftconvolve(s[::-1], ir[:, c]) for c in range(2)], 1)[::-1]
        pre = np.argmax(np.abs(ir).sum(1) > 0)
        out = np.zeros((self.N, 2)); i0 = int(a * sr) - (len(ir) - 1 - pre)
        src0, dst0 = max(0, -i0), max(0, i0); n = min(len(r) - src0, self.N - dst0); out[dst0:dst0 + n] = r[src0:src0 + n]
        return out * self.ramp([(0, 0), (start, 0), (start + .25, 1), (end - .03, 1), (end + .04, 0), (self.N / sr, 0)])[:, None]

    def third_oct(self, x, lo=63, hi=16000):
        f, P = signal.welch(x, self.sr, nperseg=8192); c = 1000 * 2 ** (np.arange(-12, 13) / 3); c = c[(c >= lo) & (c <= hi)]
        return c, np.array([10 * np.log10(P[(f >= k / 2 ** (1 / 6)) & (f < k * 2 ** (1 / 6))].sum() + 1e-20) for k in c])

    # ---------- master ----------
    def band_rms(self, x, lo, hi, win):
        s = x[win].mean(1)
        if lo:
            s = self.hp(s, lo, 4)
        if hi:
            s = self.lp(s, hi, 4)
        return 20 * np.log10(np.sqrt(np.mean(s ** 2)) + 1e-12)

    def master_filters(self, x, M, win):
        rms = 20 * np.log10(np.sqrt(np.mean(x[win] ** 2)))
        br = [self.band_rms(x, None, 180, win), self.band_rms(x, 180, 1500, win), self.band_rms(x, 1500, 6500, win), self.band_rms(x, 6500, None, win)]
        thr = lambda v: min(1, max(.001, self.db(v)))
        mb = '|'.join(f"threshold{k}={thr(br[k] + M['mb_off']):.4f}|ratio{k}={r}|attack{k}={a}|release{k}={rl}|bypass{k}=0|makeup{k}=1"
                      for k, (r, a, rl) in enumerate([(2, 30, 250), (2.2, 20, 200), (2, 8, 120), (2.5, 3, 60)]))
        return [f"lv2=p={CALF}Compressor:c=threshold={thr(rms + M['glue_off']):.4f}|ratio={M['glue_ratio']}|attack={M['glue_att']}|"
                f"release={M['glue_rel']}|knee=2.8|stereo_link=0|makeup=1",
                f"lv2=p={CALF}MultibandCompressor:c=freq0=180|freq1=1500|freq2=6500|mode=1|{mb}",
                f"lv2=p={CALF}Limiter:c=limit={self.db(M['ceiling']):.4f}|attack=5|release=60|asc=1|asc_coeff=0.5|oversampling=4|auto_level=0"], br

    def stages(self, pre, post, M, win):
        f, _ = self.master_filters(pre, M, win)
        glue = self.ffmpeg(pre, f[0], 2); mb = self.ffmpeg(glue, f[1], 2)
        for lab, z in (('in', pre), ('glue', glue), ('+multiband', mb), ('+limiter', post)):
            I, tp = self.lufs(z); self.say(f"   {lab:11s} {I:6.1f} LUFS  peak {tp:5.1f} dBTP")
        seg = slice(int(.5 * self.sr), self.N - int(.5 * self.sr))
        a_, b_ = mb[seg].mean(1), post[seg].mean(1)
        lag = max(range(0, int(.012 * self.sr)), key=lambda k: np.dot(a_[:len(a_) - k], b_[k:]))
        post = np.roll(post, -lag, axis=0)
        gr = self.env_db(post[seg].mean(1), .02) - self.env_db(mb[seg].mean(1), .02); loud = self.env_db(mb[seg].mean(1), .02) > -40
        self.say(f"   limiter gain reduction: median {-np.median(gr[loud]):.1f} dB, 95% {-np.percentile(gr[loud], 5):.1f} dB, max {-gr[loud].min():.1f} dB")
        for lab, a, b in (('glue', pre, glue), ('multiband', glue, mb)):
            d = self.env_db(b[seg].mean(1), .05) - self.env_db(a[seg].mean(1), .05); l2 = self.env_db(a[seg].mean(1), .05) > -40
            self.say(f"   {lab} gain change: median {np.median(d[l2]):+.1f} dB, 5% {np.percentile(d[l2], 5):+.1f} dB")


def render(cfg, pull_dir, out_dir, say=print):
    """CONFIG + pulled versions -> out_dir/<name>.wav for each output; returns the report lines"""
    man = json.load(open(os.path.join(pull_dir, 'manifest.json')))
    p = man['project']; sr = p['sampleRate']; N = p['frames']; dur = N / sr
    report = []
    def log(*a):
        s = ' '.join(str(x) for x in a); say(s); report.append(s)
    E = Engine(sr, N, log); db = E.db
    secs = cfg['sections']
    sec_of = cfg['section_of_piste']
    os.makedirs(out_dir, exist_ok=True)

    # ---------- tracks ----------
    groups = {}
    for t in man['tracks']:
        groups.setdefault(t['piste'], []).append(t)
    tracks = []
    for piste, ts in groups.items():
        for i, t in enumerate(ts):
            s = cfg['track'](t, i, len(ts))
            if s is None:
                log(f"skip {t['singer']} / {t['piste_name']} {t['label']}"); continue
            sec = sec_of[t['piste']]; S = secs[sec]
            x = E.fit(E.load(os.path.join(pull_dir, t['file'])))
            if s.get('denoise'):
                x = E.denoise(x)
            x = E.expander(x); x = E.hp(x, s.get('hp', 120))
            for band in s.get('eq', []):
                x = signal.sosfilt(E.rbj(band[0], *band[1:]), x)
            x = x * 10 ** ((-20 - E.active_rms_db(x)) / 20)
            x = E.dynamics(x, s.get('ds', (6500, 7500)))
            lev = s.get('lev', 0) + S.get('part_db', 0)
            x = x * 10 ** ((-20 - E.active_rms_db(x)) / 20 + lev / 20)
            tracks.append(dict(t=t, x=x, sec=sec, pan=s.get('pan', 0), lead=s.get('lead', False)))
            log(f"{t['singer']:10s} {t['piste_name']}{' (' + t['label'] + ')' if t['label'] else ''} v{t['n']}  {sec}  pan {s.get('pan', 0):+.2f}  level {lev:+.1f} dB")

    room_ir = E.make_ir((.75, .6, .45, .3), .008, 1.4, 1); hall_ir = E.make_ir((2.2, 1.9, 1.4, 1.0), .035, 4.0, 2)
    buses = {}
    for sec, S in secs.items():
        tr = [k for k in tracks if k['sec'] == sec]
        if not tr:
            continue
        dry = sum(E.pan2(k['x'], k['pan']) for k in tr); mono = sum(k['x'] for k in tr)
        lead = next((k for k in tr if k['lead']), tr[0])
        dbl, dbl_mono = np.zeros((N, 2)), np.zeros(N)
        if S.get('doubles'):
            delays = [22, -12, 18, -15, 26, 14, -20, 24, -17, 16]; j = 0
            for k in tr:
                spots = [(-.7, -9), (.7, -9)] if k['lead'] and abs(k['pan']) < .2 else [(-np.sign(k['pan'] or 1) * min(.9, .7 + abs(k['pan']) / 2), -5.5)]
                for pan, lv in spots:
                    d = E.adt(k['x'], delays[j % len(delays)], j) * db(lv); dbl += E.pan2(d, pan); dbl_mono += d; j += 1
        room = E.reverb((mono + dbl_mono) * db(S['room']), room_ir, 180, 10000)
        hall_auto = E.ramp_db(S['hall_auto']) if S.get('hall_auto') else db(S['hall'])
        hall_send = (mono - lead['x'] + dbl_mono) * hall_auto + lead['x'] * hall_auto * db(S.get('hall_lead', 0))
        hall = E.reverb(hall_send, hall_ir, 250, 8500)
        dl = S.get('delay')
        dly = E.pingpong(lead['x'] * E.ramp_db(dl['auto']), dl['d'], dl['fb']) if dl else np.zeros((N, 2))
        bus = dry + dbl + room + hall + dly
        w = E.win(*S['window'])
        rel = lambda z: 20 * np.log10(np.std(z[w]) / np.std(dry[w]))
        log(f"{sec}: wet vs dry room {rel(room):+.1f} dB, hall {rel(hall):+.1f} dB, delay {rel(dly) if dl else -99:+.1f} dB"
            + (f", doubles {rel(dbl):+.1f} dB" if S.get('doubles') else ''))
        if S.get('crush') is not None:
            par, gr, lag = E.crush(dry + dbl, w); par *= db(S['crush']); bus += par
            log(f"{sec}: parallel crush {gr:+.1f} dB, latency {lag}, level vs dry {rel(par):+.1f} dB")
        if S.get('swell'):
            sw = S['swell']; z = E.swell(mono + dbl_mono, hall_ir, sw['a'], sw['b'], sw['start'], sw['end'])
            r_sw = np.sqrt(np.mean(z[E.win(sw['end'] - .3, sw['end'] - .02)] ** 2)); r_ch = np.sqrt(np.mean(dry[E.win(sw['end'], sw['end'] + 1)] ** 2))
            bus += z * (r_ch / (r_sw + 1e-12)) * db(sw['db'])
        if S.get('width') is not None:
            bus = E.width(bus, S['width'])
        buses[sec] = bus

    # ---------- EQ match to a reference (tone only) ----------
    em = cfg.get('eq_match')
    if em:
        ref = E.load(em['file'])
        total = sum(buses.values()); w = E.win(*em['window'])
        c, Lr = E.third_oct(ref[:int(em['ref_s'] * sr)]); _, Lm = E.third_oct(total[w].mean(1))
        mid = (c >= 200) & (c <= 8000)
        diff = (Lr - Lr[mid].mean()) - (Lm - Lm[mid].mean())
        diff = np.convolve(np.pad(diff, 1, mode='edge'), np.ones(3) / 3, 'valid')
        corr = np.clip(em.get('amount', .5) * diff, -em.get('clamp', 3), em.get('clamp', 3)); corr[(c < em.get('lo', 315)) | (c > em.get('hi', 14000))] = 0
        fir = signal.firwin2(2047, np.r_[0, c, sr / 2], np.r_[1, 10 ** (corr / 20), 10 ** (corr[-1] / 20)], fs=sr)
        buses = {k: np.stack([signal.fftconvolve(v[:, ch], fir, 'same') for ch in range(2)], 1) for k, v in buses.items()}
        log("EQ match: " + "  ".join(f"{f:.0f}:{v:+.1f}" for f, v in zip(c, corr) if abs(v) >= .05))

    # ---------- extras (e.g. a drum hit from the record) ----------
    extras = {}
    for name, X in cfg.get('extras', {}).items():
        h = E.load(X['file'], mono=False); h = h.T if h.ndim > 1 else np.stack([h, h], 1)
        h = h[int(X['seg'][0] * sr):int(X['seg'][1] * sr)].copy(); fo = int(.38 * sr); h[-fo:] *= np.linspace(1, 0, fo)[:, None]
        total = sum(buses.values()); vr = np.sqrt(np.mean(total[E.win(*X['ref_window'])] ** 2))
        h *= vr / np.sqrt(np.mean(h[:int(.4 * sr)] ** 2)) * db(X.get('db', 0))
        H = np.zeros((N, 2)); i = int(X['at'] * sr); H[i:i + len(h)] = h[:N - i]; extras[name] = H

    # ---------- master, iterated to the section targets ----------
    M = cfg['master']; main = M['main']; mw = E.win(*secs[main]['window'])
    outs = {}
    for out_name, O in cfg['outputs'].items():
        add = sum((extras[e] for e in O.get('extras', [])), np.zeros((N, 2)))
        gains = {k: 0.0 for k in buses}
        x = sum(buses.values()) + add
        g = -17 - 20 * np.log10(np.sqrt(np.mean(x[mw] ** 2)))
        for it in range(8):
            x = sum(v * db(gains[k]) for k, v in buses.items()) + add * db(gains.get(main, 0))
            f, br = E.master_filters(x * db(g), M, mw)
            y = E.ffmpeg(x * db(g), ','.join(f), 2)
            meas = {k: E.lufs(y[E.win(*secs[k]['window'])])[0] for k in buses if secs[k].get('lufs') is not None}
            err = {k: secs[k]['lufs'] - v for k, v in meas.items()}
            if all(abs(e) < .2 for e in err.values()):
                break
            g += err.get(main, 0)
            for k, e in err.items():
                if k != main:
                    gains[k] += e
        y[-int(.3 * sr):] *= np.linspace(1, 0, int(.3 * sr))[:, None]
        E.stages(x * db(g), y, M, mw)
        I, tp = E.lufs(y)
        log(f"{out_name}: drive {g:+.1f} dB, {I:.1f} LUFS, true peak {tp:.1f} dBTP, sections "
            + ", ".join(f"{k} {v:.1f}" for k, v in meas.items()) + " LUFS, section gains " + ", ".join(f"{k} {v:+.1f}" for k, v in gains.items()))
        path = os.path.join(out_dir, f"{out_name}.wav"); sf.write(path, y.astype(np.float32), sr, subtype='PCM_24'); outs[out_name] = path
    open(os.path.join(out_dir, 'report.txt'), 'w').write('\n'.join(report) + '\n')
    json.dump({'versions': [t['version'] for t in man['tracks']], 'outputs': outs}, open(os.path.join(out_dir, 'mix.json'), 'w'), indent=2)
    return outs
