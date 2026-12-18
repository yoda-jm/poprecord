#!/usr/bin/env python3
"""Demo song for a fresh PopRecord: "Frère Jacques" as a three-voice round, with synthetic guides.

Writes everything into DIR (default ./demo): one piano-like guide per voice, a click, the full
round ("record"), a song spec (specs/03-tools.md) and a list of singers. With --upload, it then
creates the song and the singers on the server, through tools/poprecord.py (POPRECORD_URL,
POPRECORD_API_TOKEN). Python standard library only (--takes needs numpy + soundfile, like
tools/poprecord.py's audio commands); the melody is traditional (public domain).

  python3 tools/demo.py --upload               # into ./demo, then create it on the server
  python3 tools/demo.py --upload --takes       # + two singers who already validated a voice
  python3 tools/demo.py out/demo               # files only
"""
import argparse, json, math, subprocess, sys, wave
from array import array
from pathlib import Path

RATE = 48000
BPM = 96
BEAT = 60 / BPM
BAR = 4 * BEAT
INTRO_BARS = 1  # one bar of clicks before the first voice

# (MIDI note, beats): the eight bars of the tune, in F major
TUNE = (
    [(65, 1), (67, 1), (69, 1), (65, 1)] * 2
    + [(69, 1), (70, 1), (72, 2)] * 2
    + [(72, .5), (74, .5), (72, .5), (70, .5), (69, 1), (65, 1)] * 2
    + [(65, 1), (60, 1), (65, 2)] * 2
)
VOICES = [
    {'id': 'v1', 'name': 'Voice 1', 'octave': 0, 'enter_bar': 0},
    {'id': 'v2', 'name': 'Voice 2', 'octave': 0, 'enter_bar': 2},
    {'id': 'v3', 'name': 'Voice 3', 'octave': -12, 'enter_bar': 4},
]
PASSES = 2  # each voice sings the tune twice
SONG_BARS = INTRO_BARS + 8 * PASSES + max(v['enter_bar'] for v in VOICES) + 1
FRAMES = round(SONG_BARS * BAR * RATE)


_notes = {}


def note_wave(midi, dur_s, gain):
    """a soft piano-like note (a few decaying partials), rendered once per (pitch, length)"""
    key = (midi, round(dur_s, 4), gain)
    if key not in _notes:
        f = 440 * 2 ** ((midi - 69) / 12)
        w = []
        for i in range(round(min(dur_s + .25, 3) * RATE)):
            t = i / RATE
            env = min(1, t / .005) * math.exp(-t * 3) * (1 if t < dur_s else math.exp(-(t - dur_s) * 25))
            w.append(gain * env * sum(math.sin(2 * math.pi * f * k * t) / k ** 1.6 for k in (1, 2, 3, 4)))
        _notes[key] = w
    return _notes[key]


def tone(buf, start_s, dur_s, midi, gain=.25):
    a = round(start_s * RATE)
    for i, x in enumerate(note_wave(midi, dur_s, gain)[: max(0, len(buf) - a)]):
        buf[a + i] += x


def click(buf, start_s, accent):
    f = 1600 if accent else 1000
    a = round(start_s * RATE)
    for i in range(round(.03 * RATE)):
        if a + i < len(buf):
            t = i / RATE
            buf[a + i] += (.5 if accent else .35) * math.exp(-t * 180) * math.sin(2 * math.pi * f * t)


def voice_notes(v):
    """[(start_s, dur_s, midi)] of one voice"""
    out, t = [], (INTRO_BARS + v['enter_bar']) * BAR
    for _ in range(PASSES):
        for midi, beats in TUNE:
            out.append((t, beats * BEAT * .92, midi + v['octave']))
            t += beats * BEAT
    return out


def write_wav(path, buf):
    peak = max(1e-9, max(abs(x) for x in buf))
    g = min(1, .89 / peak)
    pcm = array('h', (round(max(-1, min(1, x * g)) * 32767) for x in buf))
    if sys.byteorder == 'big':
        pcm.byteswap()
    with wave.open(str(path), 'wb') as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(RATE); w.writeframes(pcm.tobytes())


def build(out: Path, takes=False):
    out.mkdir(parents=True, exist_ok=True)
    full = [0.0] * FRAMES
    refs = []
    for v in VOICES:
        buf = [0.0] * FRAMES
        for s, d, m in voice_notes(v):
            tone(buf, s, d, m)
        write_wav(out / f"guide-{v['id']}.wav", buf)
        for i, x in enumerate(buf):
            full[i] += x
        refs.append({'file': f"guide-{v['id']}.wav", 'name': f"Piano · {v['name']}", 'kind': 'notes', 'gain_db': -4})
        print('wrote', out / f"guide-{v['id']}.wav")
    beats = [[b * BEAT, b % 4 == 0] for b in range(SONG_BARS * 4)]
    buf = [0.0] * FRAMES
    for t, acc in beats:
        click(buf, t, acc)
    write_wav(out / 'click.wav', buf)
    write_wav(out / 'round.wav', full)
    refs = [{'file': 'round.wav', 'name': 'The whole round', 'kind': 'record', 'gain_db': -6}] + refs + [
        {'file': 'click.wav', 'name': 'Click', 'kind': 'click', 'gain_db': -10, 'muted': True}]
    markers = [{'t': 0, 'label': 'Count-in'}]
    for v in VOICES:
        markers.append({'t': (INTRO_BARS + v['enter_bar']) * BAR, 'label': f"{v['name']} enters"})
    markers.append({'t': (INTRO_BARS + 8) * BAR, 'label': 'Second time'})
    spec = {
        'title': 'Frère Jacques (demo round)',
        'sample_rate': RATE,
        'duration_s': FRAMES / RATE,
        'pistes': [{'id': v['id'], 'name': v['name'], 'guide_ref': f"Piano · {v['name']}",
                    'notes': [[voice_notes(v)[0][0], voice_notes(v)[0][2]]]} for v in VOICES],
        'markers': sorted(markers, key=lambda m: m['t']),
        'bpm': BPM, 'beats_per_bar': 4, 'beat_s': 0,
        'refs': refs,
    }
    if takes:  # the piano guides stand in for two singers' validated takes
        spec['seeds'] = [
            {'singer': 'Sam', 'piste': 'v1', 'file': 'guide-v1.wav', 'start_s': 0, 'validate': 'demo take'},
            {'singer': 'Robin', 'piste': 'v2', 'file': 'guide-v2.wav', 'start_s': 0, 'validate': 'demo take'},
        ]
    (out / 'spec.json').write_text(json.dumps(spec, indent=1, ensure_ascii=False))
    singers = [{'name': n, 'color': c} for n, c in
               [('Alex', '#ff3d9a'), ('Sam', '#3d8bff'), ('Robin', '#ffb020'), ('Charlie', '#20b070')]]
    (out / 'singers.json').write_text(json.dumps(singers, indent=1))
    print('wrote', out / 'spec.json', 'and', out / 'singers.json')


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('dir', nargs='?', default='demo')
    ap.add_argument('--upload', action='store_true', help='create the singers and the song on the server')
    ap.add_argument('--takes', action='store_true', help='also seed two validated voices (needs numpy + soundfile)')
    a = ap.parse_args()
    out = Path(a.dir)
    build(out, a.takes)
    if a.upload:
        cli = [sys.executable, str(Path(__file__).with_name('poprecord.py'))]
        subprocess.run(cli + ['singers', str(out / 'singers.json')], check=True)
        subprocess.run(cli + ['create-project', str(out / 'spec.json')], check=True)


if __name__ == '__main__':
    main()
