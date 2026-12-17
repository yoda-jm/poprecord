#!/usr/bin/env python3
"""Build a Logic Pro project (.logicx) from a PopRecord manifest (JSON), with the vendored `logicx`
writer (LogicProFormatWriter, MIT, see logicx/LICENSE and VENDORED.md).

    python3 build_logicx.py manifest.json out.logicx

Manifest (all positions in frames of the song's timeline, frame 0 = the song's start):

    {"sampleRate": 48000, "frames": 9196800,
     "tempo": {"bpm": 160, "beatFrame": 10642} | {"beats": [frame, ...], "downbeat": frame},
     "beatsPerBar": 4,
     "markers": [{"frame": 0, "label": "Intro"}],
     "audio": [{"name": "Prise 1", "regions": [{"file": "/abs/x.wav", "startFrame": 7440, "name": "Prise 1"}]}],
     "midi":  [{"name": "Notes · Basse", "notes": [[frame, midi], ...]}]}

Timeline: one Logic bar of lead-in (silence) is added when the first downbeat is not at frame 0,
so the song's grid falls on Logic's bars (the first downbeat = bar 2) at the song's tempo. Logic
places regions on 960-PPQ ticks: each region goes on the tick at or before its frame and its audio
gets the missing samples (< 1 tick) of silence in front, so it sounds where PopRecord plays it.
Writes a JSON summary on stdout.
"""
from __future__ import annotations

import json
import math
import struct
import subprocess
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from logicx.projectdata import ProjectData, synthesize_av_region_bundle  # noqa: E402
from logicx.takes_write import pack_take_folder  # noqa: E402
from logicx.takes import set_folders_expanded  # noqa: E402

PPQ = 960


# ---------- faster waveform overview ----------
def _fast_lgwv(data: bytes) -> bytes:
    """Drop-in for logicx's `_ensure_wav_lgwv`: same chunk layout and size (the size is what Logic
    checks), peaks from the high byte of every 8th sample of the first channel instead of every
    sample: the overview is cosmetic (Logic redraws it), and the full scan was ~90 % of an export
    (28 s for a 17-track, 3-minute song)."""
    import zlib
    from logicx import projectdata as P
    if len(data) < 12 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return data
    i, bits, ch, sr, off, size = 12, 16, 2, 44100, None, None
    while i + 8 <= len(data):
        cid = data[i:i + 4]
        sz = struct.unpack_from("<I", data, i + 4)[0]
        if cid == b"LGWV":
            return data
        if cid == b"fmt " and sz >= 16:
            _af, ch, sr, _br, _ba, bits = struct.unpack_from("<HHIIHH", data, i + 8)
        elif cid == b"data":
            off, size = i + 8, sz
        i += 8 + sz + (sz & 1)
    if off is None or bits not in (16, 24) or ch < 1:
        return P._ensure_wav_lgwv_orig(data)
    bps = bits // 8
    frames = size // (ch * bps)
    bins = (frames + 255) // 256
    sub = 8
    hi = data[off + bps - 1:off + frames * ch * bps:ch * bps * sub]  # signed high bytes
    per = 256 // sub
    import array
    a = array.array("b")
    a.frombytes(hi)
    peaks = bytearray(2 * bins)
    for b in range(bins):
        blk = a[b * per:(b + 1) * per]
        if blk:
            peaks[2 * b] = min(blk) & 0xFF
            peaks[2 * b + 1] = max(blk) & 0xFF
    ck = P._LGWV_FMT_CHECKSUM.get((sr, ch, bits))
    if ck is None:
        ck = zlib.crc32(bytes(peaks)) & 0xFFFFFFFF
    body = struct.pack("<II", frames, ck) + bytes(peaks)
    chunk = b"LGWV" + struct.pack("<I", len(body)) + body
    if len(chunk) & 1:
        chunk += b"\x00"
    out = bytearray(data) + chunk
    struct.pack_into("<I", out, 4, len(out) - 8)
    return bytes(out)


def _install_fast_lgwv() -> None:
    from logicx import projectdata as P
    if not hasattr(P, "_ensure_wav_lgwv_orig"):
        P._ensure_wav_lgwv_orig = P._ensure_wav_lgwv
        P._ensure_wav_lgwv = _fast_lgwv


# ---------- timeline: frames <-> ticks ----------
class Timeline:
    """Piecewise-constant tempo: points [(tick, bpm)] (bpm quantised as Logic stores it, 1e-4),
    frame 0 at tick `origin`."""

    def __init__(self, rate: int, points: list[tuple[int, float]], origin_tick: float):
        self.rate = rate
        self.points = [(t, round(b * 10000) / 10000) for t, b in points]
        # frame of each tempo point, from tick 0 (= frame -origin_frames)
        self.frames = [0.0]
        for (t0, b0), (t1, _b1) in zip(self.points, self.points[1:]):
            self.frames.append(self.frames[-1] + (t1 - t0) / PPQ * 60.0 / b0 * rate)
        self.origin = 0.0
        self.origin = self._frame_raw(origin_tick)  # absolute frame (from tick 0) of song frame 0

    def _frame_raw(self, tick: float) -> float:
        i = max(k for k, (t, _b) in enumerate(self.points) if t <= tick) if tick >= 0 else 0
        t, b = self.points[i]
        return self.frames[i] + (tick - t) / PPQ * 60.0 / b * self.rate

    def frame(self, tick: float) -> float:
        """Song frame of a tick."""
        return self._frame_raw(tick) - self.origin

    def tick(self, frame: float) -> float:
        """Tick of a song frame."""
        a = frame + self.origin
        i = max(k for k, f in enumerate(self.frames) if f <= a) if a >= 0 else 0
        t, b = self.points[i]
        return t + (a - self.frames[i]) / self.rate * b / 60.0 * PPQ


def build_timeline(m: dict) -> tuple[Timeline, int]:
    rate = int(m["sampleRate"])
    bpb = int(m.get("beatsPerBar") or 4)
    tempo = m.get("tempo") or {}
    beats = sorted(set(int(x) for x in tempo.get("beats") or []))
    if len(beats) >= 2:
        down = int(tempo.get("downbeat", beats[0]))
        beats = [f for f in beats if f >= down] or beats
        down = beats[0]
        first_len = beats[1] - beats[0]
        lead_bars = math.ceil(down / (bpb * first_len)) if down > 0 else 0
        lead = lead_bars * bpb * PPQ
        # One tempo per run of beats that a straight line fits within 2 ms: rendered beat maps
        # jitter by a sample or two, which would otherwise make a tempo event on every beat.
        tol = 0.002 * rate
        pts, i = [], 0
        while i < len(beats) - 1:
            j = i + 1
            while j + 1 < len(beats):
                step = (beats[j + 1] - beats[i]) / (j + 1 - i)
                if all(abs(beats[i] + step * (k - i) - beats[k]) <= tol for k in range(i, j + 2)):
                    j += 1
                else:
                    break
            pts.append((lead + i * PPQ, 60.0 * rate * (j - i) / (beats[j] - beats[i])))
            i = j
        first_len = 60.0 * rate / pts[0][1]
        if lead:
            pts.insert(0, (0, pts[0][1]))
        origin = lead - down / first_len * PPQ
        return Timeline(rate, pts, origin), lead_bars
    bpm = float(tempo.get("bpm") or 120.0)
    beat = 60.0 * rate / bpm
    bar = beat * bpb
    bf = float(tempo.get("beatFrame") or 0)
    down = bf - math.floor(bf / bar) * bar  # earliest downbeat at or after frame 0
    if down >= bar - 0.5:
        down = 0.0
    lead_bars = 1 if down > 0.5 else 0
    origin = lead_bars * bpb * PPQ - down / beat * PPQ
    return Timeline(rate, [(0, bpm)], origin), lead_bars


# ---------- WAV I/O (PCM 16/24/32 and float 32, any channel count) ----------
def read_wav(path: Path) -> tuple[dict, bytes]:
    d = path.read_bytes()
    if d[:4] != b"RIFF" or d[8:12] != b"WAVE":
        raise ValueError(f"not a WAV file: {path.name}")
    i, fmt, data = 12, None, None
    while i + 8 <= len(d):
        cid, size = d[i:i + 4], struct.unpack_from("<I", d, i + 4)[0]
        if cid == b"fmt ":
            tag, ch, rate, _br, _ba, bits = struct.unpack_from("<HHIIHH", d, i + 8)
            if tag == 0xFFFE and size >= 26:
                tag = struct.unpack_from("<H", d, i + 8 + 24)[0]
            fmt = {"format": tag, "channels": ch, "rate": rate, "bits": bits}
        elif cid == b"data":
            data = d[i + 8:i + 8 + size]
            break
        i += 8 + size + (size & 1)
    if fmt is None or data is None:
        raise ValueError(f"bad WAV file: {path.name}")
    return fmt, data


def to_pcm(fmt: dict, data: bytes) -> tuple[dict, bytes]:
    """Integer PCM as Logic writes it: float -> 24-bit, 8/32-bit int -> 24-bit."""
    if fmt["format"] == 1 and fmt["bits"] in (16, 24):
        return fmt, data
    n = len(data) // (fmt["bits"] // 8)
    if fmt["format"] == 3 and fmt["bits"] == 32:
        vals = struct.unpack(f"<{n}f", data[:n * 4])
        ints = [max(-8388608, min(8388607, int(round(v * 8388607)))) for v in vals]
    elif fmt["format"] == 1 and fmt["bits"] == 32:
        ints = [v >> 8 for v in struct.unpack(f"<{n}i", data[:n * 4])]
    else:
        raise ValueError(f"unsupported WAV format {fmt}")
    out = bytearray(3 * n)
    for k, v in enumerate(ints):
        out[3 * k:3 * k + 3] = (v & 0xFFFFFF).to_bytes(3, "little")
    return {**fmt, "format": 1, "bits": 24}, bytes(out)


def write_wav(path: Path, fmt: dict, data: bytes) -> None:
    ch, rate, bits = fmt["channels"], fmt["rate"], fmt["bits"]
    ba = ch * bits // 8
    hdr = (b"RIFF" + struct.pack("<I", 36 + len(data)) + b"WAVE"
           + b"fmt " + struct.pack("<IHHIIHH", 16, 1, ch, rate, rate * ba, ba, bits)
           + b"data" + struct.pack("<I", len(data)))
    # with its LGWV overview already, so the bundle writer copies the file instead of holding it
    path.write_bytes(_fast_lgwv(hdr + data + (b"\0" if len(data) & 1 else b"")))


def load_audio(src: Path, tmp: Path) -> tuple[dict, bytes]:
    if src.suffix.lower() == ".flac":
        dst = tmp / (src.stem + ".decoded.wav")
        subprocess.run(["flac", "-d", "-s", "-f", "-o", str(dst), str(src)], check=True)
        src = dst
    return to_pcm(*read_wav(src))


def safe_name(s: str) -> str:
    s = "".join("_" if c in '/\\:*?"<>|\0' else c for c in s).strip() or "audio"
    return s[:80]


# ---------- build ----------
def build(manifest: dict, out: Path) -> dict:
    _install_fast_lgwv()
    rate = int(manifest["sampleRate"])
    if rate not in (44100, 48000):
        raise ValueError(f"Logic writer supports 44.1 and 48 kHz, not {rate}")
    tl, lead_bars = build_timeline(manifest)
    bpb = int(manifest.get("beatsPerBar") or 4)

    audio_tracks = [a for a in manifest.get("audio", []) if a.get("regions")]
    midi_tracks = [m for m in manifest.get("midi", []) if m.get("notes")]
    if not audio_tracks:
        raise ValueError("no audio")

    with tempfile.TemporaryDirectory(prefix="poprecord-logic-") as td:
        tmp = Path(td)
        regions, used, file_of = [], set(), {}
        for ti, tr in enumerate(audio_tracks, start=1):
            for ri, rg in enumerate(tr["regions"]):
                fmt, data = load_audio(Path(rg["file"]), tmp)
                if fmt["rate"] != rate:
                    raise ValueError(f"{rg['file']}: {fmt['rate']} Hz in a {rate} Hz project")
                block = fmt["channels"] * fmt["bits"] // 8
                start = int(rg.get("startFrame", 0))
                if start < 0:  # head before the song's start: cut it
                    data, start = data[-start * block:], 0
                tick = math.floor(tl.tick(start) + 1e-6)
                pad = max(0, int(round(start - tl.frame(tick))))
                data = b"\0" * (pad * block) + data
                base = safe_name(rg.get("name") or tr["name"])
                name, k = base, 1
                while name.lower() in used:
                    k += 1
                    name = f"{base} {k}"
                used.add(name.lower())
                wav = tmp / f"{name}.wav"
                write_wav(wav, fmt, data)
                file_of[(ti, ri)] = (len(regions), tl.frame(tick), len(data) // block)
                regions.append((ti, wav, tick))

        midi_regions = []
        for mi, mt in enumerate(midi_tracks, start=1):
            ons = sorted((tl.tick(f), int(p)) for f, p in mt["notes"])
            notes = []
            for k, (t, p) in enumerate(ons):
                nxt = ons[k + 1][0] if k + 1 < len(ons) else t + PPQ
                length = max(30, int((min(nxt, t + bpb * PPQ) - t) * 0.92))
                notes.append((int(round(t)), max(0, min(127, p)), 90, length))
            midi_regions.append((mi, notes, 0, mt["name"]))

        synthesize_av_region_bundle(
            None, out,
            instruments=len(midi_tracks) - 1 if midi_tracks else 0,
            audio=len(audio_tracks) - 1,
            audio_regions=regions, midi_regions=midi_regions,
            inst_names=[m["name"] for m in midi_tracks[1:]] or None,
            audio_names=[a["name"] for a in audio_tracks[1:]] or None,
            stereo=True, drummer=False, verbose=False,
        )

    alt = out / "Alternatives" / "000"
    pd = ProjectData.parse((alt / "ProjectData").read_bytes())
    pd.set_tempo_map(tl.points, ppq=PPQ)
    pd.set_meter_map([(0, bpb, 4)], ppq=PPQ)
    markers = [(int(round(tl.tick(mk["frame"]))), str(mk["label"]))
               for mk in manifest.get("markers", [])]
    if markers:
        pd.set_markers(markers, ppq=PPQ)
    folders = 0
    for ti, tr in enumerate(audio_tracks, start=1):
        tf = tr.get("takeFolder")
        if not tf or len(tr["regions"]) < 1:
            continue
        nums = tf.get("numbers") or list(range(1, len(tr["regions"]) + 1))
        takes = [{"file": file_of[(ti, ri)][0], "number": nums[ri]} for ri in range(len(tr["regions"]))]
        comp = None
        if tf.get("comp"):
            comp = []
            for sec in tf["comp"]:
                f, f0, n = file_of[(ti, int(sec["region"]))]
                # a section past its take's end (PopRecord plays silence there) would make Logic
                # trim the region and warn "durée de fichiers audio a changé" (lab X01): clamp it
                a = min(max(0, int(round(sec["start"] - f0))), n)
                b = min(max(0, int(round(sec["end"] - f0))), n)
                if b > a:
                    comp.append({"file": f, "start": a, "end": b})
            comp = comp or None
        starts = {file_of[(ti, ri)][0]: file_of[(ti, ri)][1] for ri in range(len(tr["regions"]))}
        pack_take_folder(pd, takes, comp, name=tr["name"],
                         ticks_per_sample=lambda smp, f: tl.tick(starts[f] + smp))
        folders += 1
    if folders:  # folded like a fresh recording (the user found them unfolded by default)
        set_folders_expanded(pd, bool(manifest.get("expandTakeFolders")))
    set_placement_channels(pd)
    rename_first_tracks(pd, audio_tracks[0]["name"], midi_tracks[0]["name"] if midi_tracks else None)
    style_tracks(pd, audio_tracks, file_of, midi_tracks)
    if not midi_tracks and not manifest.get("keepInstrument"):
        drop_instrument_row(pd)
    (alt / "ProjectData").write_bytes(pd.serialize())
    import plistlib
    mdp = alt / "MetaData.plist"
    md = plistlib.loads(mdp.read_bytes())
    md["BeatsPerMinute"] = float(tl.points[0][1])
    md["NumberOfBars"] = int(math.ceil(tl.tick(int(manifest.get("frames", 0))) / (bpb * PPQ))) + 2
    mdp.write_bytes(plistlib.dumps(md, fmt=plistlib.FMT_BINARY))
    return {"audioTracks": len(audio_tracks), "regions": len(regions), "midiTracks": len(midi_tracks),
            "markers": len(markers), "tempoEvents": len(tl.points), "leadBars": lead_bars,
            "takeFolders": folders}

# Logic's fader / send scale (lab R11, R12): dB -> value 0..127 (90 = 0 dB), piecewise linear
_FADER = [(-60.0, 0.0), (-20.0, 28.46), (-10.0, 50.16), (-6.0, 63.78), (0.0, 90.0), (6.0, 127.0)]


def fader_value(db: float) -> float:
    pts = _FADER
    if db <= pts[0][0]:
        return 0.0
    for (d0, v0), (d1, v1) in zip(pts, pts[1:]):
        if db <= d1:
            return v0 + (v1 - v0) * (db - d0) / (d1 - d0)
    return 127.0


def _set_fader(raw: bytearray, off_int: int, off_fine: int, db: float) -> None:
    v = fader_value(db)
    i = int(v)
    raw[off_int] = i
    struct.pack_into("<I", raw, off_fine, int((v - i) * (1 << 24)) | (i << 24))


def style_tracks(pd: ProjectData, audio_tracks: list, file_of: dict, midi_tracks: list = ()) -> None:
    """Per-track look and mix from manifest audio[].style (all optional):
    color 1..120 (regions + icon tile; lab C6: 73-96 = palette row 1), icon (u16 id, lab C3/C5/R08:
    0x10cc female singer, 0x10cb male singer, 0x10c7 choir), volumeDb, pan (-64..63), muted."""
    from logicx import projectdata as P
    ivs = {}
    for r in pd.records:
        # audio strips only: a MIDI guide track can share an audio track's name ("Notes · Alto")
        if r.tag == b"ivnE" and len(r.raw) > 0x24 + 0xa2 and not P._is_instrument_ivne(pd, r):
            n = struct.unpack_from("<H", r.raw, 0x24 + 0x9e)[0]
            ivs.setdefault(r.raw[0x24 + 0xa0:0x24 + 0xa0 + n].decode("utf-8", "replace"), r)
    insts = {}
    for r in pd.records:
        if r.tag == b"ivnE" and len(r.raw) > 0x24 + 0xa2 and P._is_instrument_ivne(pd, r):
            n = struct.unpack_from("<H", r.raw, 0x24 + 0x9e)[0]
            insts.setdefault(r.raw[0x24 + 0xa0:0x24 + 0xa0 + n].decode("utf-8", "replace"), r)
    tracks = [(ti, tr, ivs) for ti, tr in enumerate(audio_tracks, start=1)]
    tracks += [(None, tr, insts) for tr in midi_tracks]
    for ti, tr, by_name in tracks:
        st = tr.get("style") or {}
        if not st:
            continue
        iv = by_name.get(tr["name"])
        if iv is None:
            continue
        raw = bytearray(iv.raw)
        if st.get("icon") is not None:
            struct.pack_into("<H", raw, 0x24 + 0x94, int(st["icon"]))
        if st.get("color"):
            raw[0x24 + 0x9a], raw[0x24 + 0x9b] = 0, int(st["color"]) & 0x7F
        iv.raw = bytes(raw)
        if st.get("color") and ti is not None:
            files = {v[0] for k, v in file_of.items() if k[0] == ti}
            for r in pd.records:
                if r.tag == b"gRuA" and (struct.unpack_from("<I", r.raw, 0x08)[0] >> 18) in files:
                    g = bytearray(r.raw)
                    g[0x24 + 0x03] = int(st["color"]) & 0x7F
                    r.raw = bytes(g)
        oc = P._ocua_for_channel(pd, struct.unpack_from("<I", iv.raw, 0x08)[0])
        if oc is not None and (st.get("volumeDb") is not None or st.get("pan") is not None
                               or st.get("muted")):
            o = bytearray(oc.raw)
            if st.get("muted"):  # lab R14: strip +0x5a bit 0 = mute (bit 1 = muted by a solo)
                o[0x24 + 0x5a] |= 0x01
            if st.get("volumeDb") is not None:
                _set_fader(o, 0x24 + 0x55, 0x24 + 0x74, float(st["volumeDb"]))
            if st.get("pan") is not None:
                o[0x24 + 0x59] = max(0, min(127, 64 + int(st["pan"])))
            oc.raw = bytes(o)


def set_placement_channels(pd: ProjectData) -> None:
    """Every arrange placement (+0x10) names its row's channel, as Logic writes it (lab S0); the
    seed leaves the instrument's channel (0x58) on every region, which breaks take folders (T05a)."""
    from logicx.takes import iter_placements
    from logicx.takes_write import row_channel
    for r in pd.records:
        if r.tag != b"qSvE" or struct.unpack_from("<I", r.raw, 0x08)[0] != 0x040000:
            continue
        raw = bytearray(r.raw)
        for o, ev in iter_placements(r.raw):
            ch = row_channel(pd, ev[0x14])
            if ch and ev[0x15:0x17] == b"\0\0":
                struct.pack_into("<I", raw, 0x24 + o + 0x10, ch)
        r.raw = bytes(raw)


def drop_instrument_row(pd: ProjectData) -> bool:
    """Remove the seed's instrument track ('Inst 1') when the song has no MIDI guide: delete its
    arrange row (karT 0x40000), renumber the rows after it, and move every region placement that
    named a later row (placement event +0x14 = 1-based row number). Validated in Logic (lab E10b)."""
    from logicx import projectdata as P
    from logicx.takes import iter_placements
    rows = [(i, r) for i, r in enumerate(pd.records)
            if r.tag == b"karT" and len(r.raw) == 93 and P._u32(r.raw, 0x08) == 0x040000]
    ivs = {P._u32(r.raw, P.IVNE_IDX): r for r in pd.records if r.tag == b"ivnE"}
    hit = next(((i, r) for i, r in rows
                if (iv := ivs.get(P._u32(r.raw, P.KART_CHAN))) is not None and P._is_instrument_ivne(pd, iv)),
               None)
    if hit is None:
        return False
    i0, r0 = hit
    o0 = struct.unpack_from("<H", r0.raw, 0x12)[0]
    for _i, r in rows:
        o = struct.unpack_from("<H", r.raw, 0x12)[0]
        if o > o0:
            b = bytearray(r.raw)
            struct.pack_into("<H", b, 0x12, o - 1)
            r.raw = bytes(b)
    del pd.records[i0]
    for r in pd.records:
        # only the arrangement's own region list (idx 0x40000): take-folder lanes use +0x14 otherwise
        if r.tag != b"qSvE" or len(r.raw) < 0x24 or P._u32(r.raw, 0x08) != 0x040000:
            continue
        raw = bytearray(r.raw)
        for o, ev in iter_placements(r.raw):
            if ev[0x14] > o0 + 1 and ev[0x15:0x17] == b"\0\0":
                raw[0x24 + o + 0x14] -= 1
        r.raw = bytes(raw)
    return True



def rename_first_tracks(pd: ProjectData, audio_name: str, inst_name: str | None) -> None:
    """The seed's own tracks keep 'Audio 1' / 'Inst 1': give them their names too."""
    from logicx import projectdata as P
    chans = {P._u32(r.raw, P.KART_CHAN) for r in pd.records
             if r.tag == b"karT" and len(r.raw) == 93 and P._u32(r.raw, 0x08) == 0x040000
             and P._u32(r.raw, P.KART_CHAN) != P.KART_MASTER_CHAN}
    ivs = sorted((P._u32(r.raw, P.IVNE_IDX), r) for r in pd.records
                 if r.tag == b"ivnE" and P._u32(r.raw, P.IVNE_IDX) in chans)
    first_audio = next((r for _i, r in ivs if not P._is_instrument_ivne(pd, r)), None)
    first_inst = next((r for _i, r in ivs if P._is_instrument_ivne(pd, r)), None)
    if first_audio is not None:
        first_audio.raw = P._set_ivne_name(first_audio.raw, audio_name)
    if inst_name and first_inst is not None:
        first_inst.raw = P._set_ivne_name(first_inst.raw, inst_name)


def main() -> int:
    manifest = json.loads(Path(sys.argv[1]).read_text())
    out = Path(sys.argv[2])
    print(json.dumps(build(manifest, out)))
    return 0


if __name__ == "__main__":
    sys.exit(main())

