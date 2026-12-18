# Adding a song

A PopRecord song ("project") is:

- a **timeline**: a duration at a sample rate (48 kHz by default); sample 0 is the start of the
  song, and every guide, take and mix is placed on it;
- the **voices** of the arrangement ("pistes"): soprano, alto, "voice 1"…; singers add the voice
  they sing, several singers can sing the same voice;
- **markers** (verse, chorus…), shown on the ruler and in the "go to" menu;
- **guides** ("refs"): audio files everyone hears: the record, isolated voices, a piano part per
  voice, a click;
- optionally a **tempo** (for the count-in) and a **starting note** per voice.

Songs are created with `tools/poprecord.py` (Python 3, standard library for this command) and
the API token:

```bash
export POPRECORD_URL=https://choir.example.org POPRECORD_API_TOKEN=...
python3 tools/poprecord.py create-project my-song/spec.json
```

## 1. Prepare the guides

Export every guide as a WAV file that **starts at the song's start** (sample 0 = beat 1 of the
count-in or of the song, as you decide). From a DAW, bounce every track over the same range
from the same start. Mono or stereo, any PCM bit depth; use the song's sample rate.

Typical set: the original record or a reference mix, one piano (or MIDI) part per voice, a
click. Isolated voices from a stem separator help singers a lot.

## 2. Write the spec

```json
{
  "title": "My song",
  "sample_rate": 48000,
  "duration_s": 212.5,
  "pistes": [
    { "id": "s", "name": "Soprano", "guide_ref": "Piano · Soprano", "notes": [[4.0, 67]] },
    { "id": "a", "name": "Alto", "guide_ref": "Piano · Alto" }
  ],
  "markers": [
    { "t": 0, "label": "Intro" },
    { "t": 12.5, "label": "Verse 1" }
  ],
  "bpm": 96,
  "beats_per_bar": 4,
  "beat_s": 0.0,
  "refs": [
    { "file": "record.wav", "name": "Record", "kind": "record", "gain_db": -6 },
    { "file": "piano-s.wav", "name": "Piano · Soprano", "kind": "notes" },
    { "file": "piano-a.wav", "name": "Piano · Alto", "kind": "notes" },
    { "file": "click.wav", "name": "Click", "kind": "click", "muted": true }
  ]
}
```

- `guide_ref` links a voice to its guide (by the guide's `name`).
- `notes`: `[[time_s, midi_note]]`, the note played by the "starting note" button.
- `bpm` / `beats_per_bar` / `beat_s` (time of a downbeat) enable the count-in. For a song with
  tempo changes, give a beat map instead: `"beats": [[time_s, is_downbeat], ...]`.
- `kind` sets the icon and behaviour of a guide: `record`, `voices`, `notes`, `click`, `guide`.
- Paths are relative to the spec's folder.

The complete format, including importing existing recordings (`seeds`) and mixes, is in
[specs/03-tools.md](../specs/03-tools.md). `tools/demo.py` writes a complete example
(`demo/spec.json`) next to its guides.

## 3. Create it

```bash
python3 tools/poprecord.py create-project my-song/spec.json
python3 tools/poprecord.py show <project id>
```

Later changes: `add-ref`, `patch-ref`, `set-beats`, `set-notes` (see `python3
tools/poprecord.py --help`).

## 4. Add the singers

On the Admin page, or from a file:

```bash
python3 tools/poprecord.py singers singers.json    # [{"name": "Alex", "color": "#ff3d9a"}, ...]
```
