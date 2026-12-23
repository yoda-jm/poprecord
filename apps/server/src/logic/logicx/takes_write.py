#!/usr/bin/env python3
"""Take folders and comps — WRITE path (PROJECTDATA_FORMAT.md §41, §42).

`pack_take_folder()` turns audio regions that are already placed on the arrange (e.g. by
`synthesize_av_region_bundle`, one file per take) into ONE take folder on a track: one take
lane per region, plus optionally one active comp lane ("Comp A") made of sections cut from
the takes — what Logic writes for *Pack Take Folder* followed by *Quick Swipe Comping*.

Records are cloned from Logic's own controlled save `fixtures/TAKES3.logicx` alternative 003
(b02_swipe: 3 takes packed, Comp A of 3 sections), baked into `data/takes_proto.json` by
`bake_takes_proto()` so no donor bundle is needed at run time:

  folder        a 0x20 placement on the host track, +0x20 = child sequence × 4,
                +0x0c 0x00200000 = "folder has a comp"
  child group   qeSM (name, view height = 60 × lanes, +0x08 = the child qSvE's id),
                one karT row per lane (rowType 1 take / 6 comp, fresh UUIDs), a 0x7fffffff
                karT stub, and the child qSvE with the lane placements (folder-relative)
  takes         their own gRuA (k = 0) gets flags16_b = 0x1200 | take number, regionMode 1,
                take ID @tail+0x6e; placements on take lanes are "not audible" (0x10) once a
                comp is active
  comp sections a new gRuA per section, cut from the source take's file (k = 1, 2, …):
                trim / length = the section, name "Comp A", tail+0x30 = 1, tail+0x36/+0x3e =
                section bounds in absolute event ticks (a cache Logic rewrites), tail+0x6a =
                source take ID; crossfade bytes on the placements as Logic writes them;
                lFuA EVAW+0x34 = regions referencing the file

Logic regenerates the gnoS object registry from the records on load (§10.8), so the gnoS
churn of a real pack is not written.
"""
from __future__ import annotations

import json
import os
import struct
from pathlib import Path

from .projectdata import (ProjectData, Record, REC_HEADER_SIZE, REC_SIZE_OFF, _u32)

DATA = Path(__file__).resolve().parent / "data" / "takes_proto.json"
DONOR = Path(__file__).resolve().parent.parent / "fixtures" / "TAKES3.logicx"

EV = 0x50                      # placement event size
ORIGIN = 34560                 # placement position = ORIGIN + tick
EVT_ORIGIN = 38400             # event-tick origin used by the comp-section bounds cache
LANE_H = 60                    # take-folder view height per lane (qeSM pay+0x24)
QSVE_TRAILER = bytes.fromhex("f1000000ffffff3f0000000000000000")


def _u16(b, o):
    return struct.unpack_from("<H", b, o)[0]


def _tail(raw: bytes) -> int:
    """Record offset of a gRuA's post-name 'tail' (name_end, rounded to even)."""
    nlen = _u16(raw, REC_HEADER_SIZE + 0x4a)
    return REC_HEADER_SIZE + 0x4c + nlen + (nlen & 1)


# ---------- prototype ----------
def bake_takes_proto(donor=DONOR, out=DATA):
    """Extract the take-folder prototype records from TAKES3 alt 003 into a JSON file."""
    pd = ProjectData.parse((Path(donor) / "Alternatives" / "003" / "ProjectData").read_bytes())
    recs = pd.records
    child = 0x240000
    grp = [r for r in recs if r.tag in (b"qeSM", b"karT", b"qSvE") and _u32(r.raw, 0x08) == child
           and r.raw[6] == 0x17]
    qe = next(r for r in grp if r.tag == b"qeSM")
    lanes = [r for r in grp if r.tag == b"karT" and len(r.raw) > 40]
    stub = next(r for r in grp if r.tag == b"karT" and len(r.raw) <= 40)
    qs = next(r for r in grp if r.tag == b"qSvE")
    body = qs.raw[REC_HEADER_SIZE:REC_HEADER_SIZE + _u32(qs.raw, REC_SIZE_OFF)]
    take_ev, sec_evs = body[0:EV], [body[0xf0 + i * EV:0xf0 + (i + 1) * EV] for i in range(3)]
    folder = None
    for r in recs:
        if r.tag != b"qSvE":
            continue
        b = r.raw[REC_HEADER_SIZE:REC_HEADER_SIZE + _u32(r.raw, REC_SIZE_OFF)]
        for o in range(0, len(b) - EV + 1, 4):
            if _u32(b, o) == 0x20 and _u32(b, o + 0x20) == (child >> 18) * 4 and b[o + 0x17] == 0x89:
                folder = b[o:o + EV]
    if folder is None:
        raise ValueError("folder placement not found in donor")
    data = {
        "qeSM": qe.raw.hex(),
        "take_lane": lanes[1].raw.hex(),      # an inactive take lane
        "comp_lane": lanes[3].raw.hex(),      # the active comp lane
        "stub": stub.raw.hex(),
        "qSvE_header": qs.raw[:REC_HEADER_SIZE].hex(),
        "take_event": take_ev.hex(),
        "section_events": [e.hex() for e in sec_evs],
        "folder_event": folder.hex(),
    }
    Path(out).write_text(json.dumps(data, indent=1))
    return data


def _proto():
    if DATA.exists():
        d = json.loads(DATA.read_text())
    else:
        d = bake_takes_proto()
    return {k: ([bytes.fromhex(x) for x in v] if isinstance(v, list) else bytes.fromhex(v))
            for k, v in d.items()}


# ---------- helpers ----------
def _evsq_with(pd, link_files):
    """(record index, body) of the qSvE holding the 0x24 placements of `link_files`."""
    for i, r in enumerate(pd.records):
        if r.tag != b"qSvE":
            continue
        b = r.raw[REC_HEADER_SIZE:REC_HEADER_SIZE + _u32(r.raw, REC_SIZE_OFF)]
        for o in range(0, len(b) - EV + 1, 4):
            if (_u32(b, o) == 0x24 and b[o + 0x17] == 0x89 and b[o + 0x37] == 0x8A
                    and _u32(b, o + 0x2c) // 4 in link_files):
                return i, b
    raise ValueError("take placements not found")


def _set_body(rec, body):
    h = bytearray(rec.raw[:REC_HEADER_SIZE])
    struct.pack_into("<I", h, REC_SIZE_OFF, len(body))
    rec.raw = bytes(h) + bytes(body)


def _uuid_like(u16: bytes) -> bytes:
    """Fresh time-style UUID keeping the session's middle bytes (as gRuA synthesis does)."""
    return os.urandom(4) + u16[4:8] + os.urandom(8)


def _grua(pd, file_index, k=0):
    for i, r in enumerate(pd.records):
        if r.tag == b"gRuA" and _u32(r.raw, 0x08) == file_index << 18 and _u32(r.raw, 0x0c) == k << 16:
            return i, r
    raise ValueError(f"gRuA file {file_index} k {k} not found")


def _lfua(pd, file_index):
    return next(r for r in pd.records if r.tag == b"lFuA" and _u32(r.raw, 0x08) == file_index << 18)


def _set_qesm_name(raw: bytes, name: str) -> bytes:
    # [u16 len][name][pad to even]: the donor's "Audio 1" carries a pad byte, so keeping it
    # misaligned every even-length name (lab T07c: "Soliste · prises" -> empty green block)
    nb = name.encode("utf-8")[:250]  # Logic reads names as UTF-8 (latin-1 bytes crashed Logic on a rename)
    o = REC_HEADER_SIZE + 0x10
    old = _u16(raw, o)
    new = (bytearray(raw[:o]) + struct.pack("<H", len(nb)) + nb + (b"\0" if len(nb) & 1 else b"")
           + raw[o + 2 + old + (old & 1):])
    struct.pack_into("<I", new, REC_SIZE_OFF, len(new) - REC_HEADER_SIZE)
    return bytes(new)


def row_channel(pd, row):
    """Channel id (karT payload +0x08) of the 1-based arrange row `row`, or None."""
    for r in pd.records:
        if (r.tag == b"karT" and _u32(r.raw, 0x08) == 0x40000 and len(r.raw) > REC_HEADER_SIZE + 0x0c
                and _u16(r.raw, 0x12) == row - 1):
            return _u32(r.raw, REC_HEADER_SIZE + 0x08)
    return None


# ---------- pack ----------
def pack_take_folder(pd: ProjectData, takes, comp=None, *, name="Prises", comp_name="Comp A",
                     ticks_per_sample=None):
    """Pack placed audio regions into one take folder (mutates `pd`).

    takes : [{"file": file_index, "number": take number shown by Logic}] — each file's region
            (k = 0) must already be placed (0x24) on the arrange; the folder goes on the track
            and channel of the first one, at the earliest take position. Lanes are listed in
            the given order (Logic lists the newest take first).
    comp  : optional [{"file": file_index, "start": sample, "end": sample}] — sections, in
            samples of the take's FILE (0 = the file's first sample), in song order and
            abutting. Requires `ticks_per_sample` (callable sample_in_file, file -> absolute
            tick) so the section placements and bounds land on the timeline.
    Returns the child sequence index."""
    P = _proto()
    files = [t["file"] for t in takes]
    qi, body = _evsq_with(pd, set(files))
    host = pd.records[qi]

    # 1) the take placements: remember position/track/channel, remove them
    places, keep, o = {}, bytearray(), 0
    while o < len(body):
        if (o + EV <= len(body) and _u32(body, o) == 0x24 and body[o + 0x17] == 0x89
                and _u32(body, o + 0x2c) // 4 in files and _u32(body, o + 0x28) == 0):
            places[_u32(body, o + 0x2c) // 4] = bytes(body[o:o + EV])
            o += EV
            continue
        keep += body[o:o + 4]
        o += 4
    first = places[files[0]]
    track = _u16(first, 0x14)
    # the folder belongs to the channel of the track's ROW: a placement's +0x10 may still name
    # the seed's instrument channel (0x58), and a folder on it opens as a MIDI region (lab T05a)
    chan = row_channel(pd, track) or _u32(first, 0x10)
    pos = {f: _u32(places[f], 0x04) - ORIGIN for f in files}
    fpos = min(pos.values())

    # 2) a free child sequence index and qSvE id
    seq_idx = [(_u32(r.raw, 0x08)) for r in pd.records if r.tag in (b"qeSM", b"karT", b"qSvE")]
    child = max(i for i in seq_idx if i < 0x4000000) + 0x40000
    ids = [_u32(r.raw, 0x0c) >> 16 for r in pd.records
           if r.tag == b"qSvE" and _u32(r.raw, 0x0c) & 0xFFFF == 0]
    qid = max(ids) + 1

    # 3) take IDs (project-wide, like Logic) and the take gRuAs
    tids = [_u32(r.raw, _tail(r.raw) + 0x6e) for r in pd.records if r.tag == b"gRuA"
            and len(r.raw) >= _tail(r.raw) + 0x72]
    next_id = max([0] + tids) + 1
    take_id = {}
    for t in takes:
        take_id[t["file"]] = next_id
        next_id += 1
        _i, g = _grua(pd, t["file"])
        b = bytearray(g.raw)
        tl = _tail(b)
        struct.pack_into("<H", b, REC_HEADER_SIZE + 0x04, (0x1200 if comp else 0x1000) | (t["number"] & 0xFF))
        b[tl + 0x21] = 1
        struct.pack_into("<I", b, tl + 0x66, 0xFFFFFFFF)
        struct.pack_into("<I", b, tl + 0x6a, 0)
        struct.pack_into("<I", b, tl + 0x6e, take_id[t["file"]])
        g.raw = bytes(b)

    lanes = len(takes) + (1 if comp else 0)
    events = bytearray()
    for li, t in enumerate(takes, start=1):
        ev = bytearray(P["take_event"])
        struct.pack_into("<I", ev, 0x04, ORIGIN + pos[t["file"]] - fpos)
        struct.pack_into("<I", ev, 0x0c, 0x10 if comp else (0 if li == 1 else 0x10))
        struct.pack_into("<I", ev, 0x10, chan)
        struct.pack_into("<H", ev, 0x14, li)
        struct.pack_into("<I", ev, 0x28, 0)
        struct.pack_into("<I", ev, 0x2c, t["file"] * 4)
        events += ev

    # 4) comp sections
    if comp:
        if ticks_per_sample is None:
            raise ValueError("comp needs ticks_per_sample")
        per_file = {}
        for si, s in enumerate(comp):
            f = s["file"]
            k = per_file.get(f, 0) + 1
            per_file[f] = k
            gi, g = _grua(pd, f)
            b = bytearray(g.raw)
            tl = _tail(b)
            struct.pack_into("<I", b, 0x0c, k << 16)
            struct.pack_into("<H", b, REC_HEADER_SIZE + 0x04, 0x1000 | (_u16(g.raw, REC_HEADER_SIZE + 0x04) & 0xFF))
            struct.pack_into("<I", b, REC_HEADER_SIZE + 0x06, int(s["start"]))
            struct.pack_into("<I", b, REC_HEADER_SIZE + 0x16, int(s["end"] - s["start"]))
            a_tick = int(round(ticks_per_sample(s["start"], f)))
            b_tick = int(round(ticks_per_sample(s["end"], f)))
            b[tl + 0x30] = 1
            struct.pack_into("<I", b, tl + 0x36, EVT_ORIGIN + a_tick)
            struct.pack_into("<I", b, tl + 0x3e, EVT_ORIGIN + b_tick)
            struct.pack_into("<I", b, tl + 0x66, 0xFFFFFFFF)
            struct.pack_into("<I", b, tl + 0x6a, take_id[f])
            struct.pack_into("<I", b, tl + 0x6e, 0)
            u = tl + 0x56
            b[u:u + 16] = _uuid_like(bytes(b[u:u + 16]))
            sec = Record(b"gRuA", bytes(b))
            sec.raw = ProjectData._patch_grua_name(sec.raw, comp_name)
            # after this file's last gRuA
            last = max(i for i, r in enumerate(pd.records) if r.tag == b"gRuA"
                       and _u32(r.raw, 0x08) == f << 18)
            pd.records.insert(last + 1, sec)
            # placement: final section has no "+0x43 05" and +0x48 = 0x0a
            final = si == len(comp) - 1
            ev = bytearray(P["section_events"][2 if final else 1])
            if si == 0:
                ev[0x42] = 0
            struct.pack_into("<I", ev, 0x04, ORIGIN + a_tick - fpos)
            struct.pack_into("<I", ev, 0x10, chan)
            struct.pack_into("<H", ev, 0x14, lanes)
            struct.pack_into("<I", ev, 0x28, k)
            struct.pack_into("<I", ev, 0x2c, f * 4)
            events += ev
        for f, n in per_file.items():
            lf = _lfua(pd, f)
            raw = bytearray(lf.raw)
            e = raw.find(b"EVAW")
            struct.pack_into("<I", raw, e + 0x34, 1 + n)
            lf.raw = bytes(raw)

    # 5) the child group
    qe = bytearray(_set_qesm_name(P["qeSM"], name))
    struct.pack_into("<I", qe, 0x08, child)
    struct.pack_into("<I", qe, REC_HEADER_SIZE + 0x08, qid)
    struct.pack_into("<H", qe, REC_HEADER_SIZE + 0x24 + (len(qe) - len(P["qeSM"])), LANE_H * lanes)
    # the channel ref inside the folder qeSM (0x58 in the donor)
    old_ch = _u32(P["take_event"], 0x10)
    tailq = len(qe) - len(P["qeSM"])
    # the folder's length in ticks (the donor's 4 bars cut longer takes at bar 5, lab T08a)
    if ticks_per_sample is not None:
        end = max(int(round(ticks_per_sample(_u32(_grua(pd, f)[1].raw, REC_HEADER_SIZE + 0x16), f)))
                  for f in files)
        struct.pack_into("<I", qe, REC_HEADER_SIZE + 0x56 + tailq, max(1, end - fpos))
    for o in (REC_HEADER_SIZE + 0xe6 + tailq,):
        if _u32(qe, o) == old_ch:
            struct.pack_into("<I", qe, o, chan)
    group = [Record(b"qeSM", bytes(qe))]
    for li in range(lanes):
        is_comp = comp and li == lanes - 1
        k = bytearray(P["comp_lane"] if is_comp else P["take_lane"])
        struct.pack_into("<I", k, 0x08, child)
        struct.pack_into("<I", k, 0x12, li)
        struct.pack_into("<I", k, REC_HEADER_SIZE + 0x08, chan)
        u = REC_HEADER_SIZE + 0x18
        k[u:u + 16] = _uuid_like(bytes(k[u:u + 16]))
        if not comp and li == 0:   # no comp: the first take plays
            k[REC_HEADER_SIZE + 0x03] &= ~0x08 & 0xFF
            k[REC_HEADER_SIZE + 0x2b] |= 0x04
        group.append(Record(b"karT", bytes(k)))
    st = bytearray(P["stub"])
    struct.pack_into("<I", st, 0x08, child)
    group.append(Record(b"karT", bytes(st)))
    qs = Record(b"qSvE", P["qSvE_header"])
    hb = bytearray(qs.raw)
    struct.pack_into("<I", hb, 0x08, child)
    struct.pack_into("<I", hb, 0x0c, qid << 16)
    qs.raw = bytes(hb)
    _set_body(qs, bytes(events) + QSVE_TRAILER)
    group.append(qs)
    # insert after the last cls-0x17 sequence group
    last = max(i for i, r in enumerate(pd.records) if r.tag == b"qSvE" and r.raw[6] == 0x17)
    pd.records[last + 1:last + 1] = group

    # 6) the folder placement on the host track (in place of the takes)
    fe = bytearray(P["folder_event"])
    struct.pack_into("<I", fe, 0x04, ORIGIN + fpos)
    struct.pack_into("<I", fe, 0x0c, 0x00200000 if comp else 0)
    struct.pack_into("<I", fe, 0x10, chan)
    struct.pack_into("<H", fe, 0x14, track)
    struct.pack_into("<I", fe, 0x20, (child >> 18) * 4)
    rec = host
    # place the folder before the trailer of the host EvSq (keep the other events)
    n = 0
    while n + EV <= len(keep) and _u32(keep, n) in (0x20, 0x24) and keep[n + 0x17] == 0x89:
        n += EV
    _set_body(rec, bytes(keep[:n]) + bytes(fe) + bytes(keep[n:]))
    return child >> 18
