# 03 — Tools (admin / mixer side)

`tools/poprecord.py` (Python 3, numpy + soundfile for audio commands; `POPRECORD_URL`,
`POPRECORD_API_TOKEN` from the environment or `.env`).

## Project spec (`create-project`)

```json
{
  "title": "…",
  "sample_rate": 48000,
  "duration_s": 27.6,
  "pistes": [{ "id": "hi", "name": "Voix haute", "guide_ref": "Piano · voix haute" }],
  "markers": [{ "t": 0, "label": "Couplet" }],
  "bpm": 120,
  "beats_per_bar": 4,
  "beat_s": 0.5,
  "refs": [
    {
      "file": "guide.wav",
      "name": "Piano · voix haute",
      "start_s": 0,
      "gain_db": -6,
      "muted": false,
      "kind": "guide"
    }
  ],
  "seeds": [
    {
      "singer": "…",
      "piste": "hi",
      "file": "take.wav",
      "start_s": -6.18,
      "label": "",
      "keep": [[0.45, 8.3]],
      "validate": "note"
    }
  ],
  "mixes": [{ "file": "mix.wav", "notes": "v1 …" }]
}
```

- `bpm`/`beats_per_bar`/`beat_s` (a downbeat time) are optional: they enable count-in clicks.
- `seeds` import existing recordings: `start_s` is where the file's first sample falls on the song
  timeline (negative if it starts before); `keep` = comp ranges (song seconds); `validate` makes a
  validated version (comp rendered with 6 ms edge fades).
- Relative paths are from the spec's folder.

Also accepted: `"beats": [[t_s, accent], ...]` (beat map, count-in at the local tempo) and per voice
`"notes": [[t_s, midi], ...]` (starting-note cue); ref `kind`: `record`, `voices`, `notes`, `click`,
`guide` (icon, and the transport's click toggle).

## Other commands

`singers SINGERS.json` (`[{name, color}]`), `set-beats`, `set-notes`, `patch-ref`.

`projects`, `show PROJECT`, `add-ref`, `seed`, `pull PROJECT DIR` (latest validated version of each
track + `manifest.json`), `push-mix PROJECT FILE.wav --notes … --versions …`.
