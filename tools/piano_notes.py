#!/usr/bin/env python3
"""Renders the starting-note samples (apps/web/public/piano/<midi>.flac) from a General MIDI SoundFont's Grand Piano.

  python3 tools/piano_notes.py "/usr/share/mscore-4.7/sound/MS Basic.sf3"

One note every 3 semitones (the app shifts by at most one semitone), mono, no effects, same peak level.
Needs fluidsynth, flac, numpy, soundfile, pretty_midi.
"""
import subprocess, sys, tempfile
from pathlib import Path

import numpy as np
import pretty_midi
import soundfile as sf

RATE, HOLD, LENGTH = 44100, 1.3, 1.6
OUT = Path(__file__).resolve().parent.parent / 'apps/web/public/piano'


def render(font, midi, tmp):
    song = pretty_midi.PrettyMIDI(resolution=960)
    piano = pretty_midi.Instrument(0)
    piano.notes.append(pretty_midi.Note(80, midi, 0.5, 0.5 + HOLD))
    song.instruments.append(piano)
    song.write(f'{tmp}/n.mid')
    subprocess.run(['fluidsynth', '-ni', '-q', '-R', '0', '-C', '0', '-g', '0.6', '-r', str(RATE), '-O', 's24', '-T', 'wav',
                    '-F', f'{tmp}/n.wav', font, f'{tmp}/n.mid'], check=True, capture_output=True)
    x, _ = sf.read(f'{tmp}/n.wav', always_2d=True)
    x = x.mean(1)[int(0.5 * RATE):int((0.5 + LENGTH) * RATE)]
    fade = int(0.05 * RATE)
    x[-fade:] *= np.linspace(1, 0, fade)
    return x * 0.5 / np.abs(x).max()


OUT.mkdir(parents=True, exist_ok=True)
with tempfile.TemporaryDirectory() as tmp:
    for midi in range(36, 85, 3):
        sf.write(OUT / f'{midi}.flac', render(sys.argv[1], midi, tmp), RATE, subtype='PCM_16')
