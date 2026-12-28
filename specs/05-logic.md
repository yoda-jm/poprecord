# 05 — Logic Pro projects

PopRecord writes real Logic Pro projects (`.logicx`, zipped) on the server, so a singer or the mixer
opens the song in Logic with everything in place instead of dragging WAVs onto a new project.

```
GET /api/tracks/:id/export?format=logic   owner or admin: the guides, the current comp ("Montage"),
                                          the latest validated version, every take at its place,
                                          the notes of every voice (MIDI); archived takes only
                                          with &archives=1, or when the comp uses them
GET /api/projects/:id/logic               any singer: the guides, the latest validated version of
                                          each track, the last mix, the notes of every voice
```

## How

`apps/server/src/logic.ts` writes a JSON manifest (sample rate, tempo, meter, markers, audio tracks
with their regions in frames, MIDI notes) and runs `python3 -I logic/build_logicx.py manifest out`
(one build at a time, 5 min timeout), then streams the package as a zip (`Title.logicx/...`): macOS
Archive Utility unzips it into a package that opens with a double click.

`build_logicx.py` drives the vendored `logicx` writer (LogicProFormatWriter, MIT, see
`logic/VENDORED.md`): `synthesize_av_region_bundle` (tracks + regions), then the tempo, meter and
marker maps. Stdlib only; FLAC guides are decoded with the `flac` tool. 44.1 and 48 kHz only.

## Timeline

- Logic's bar 1 is the project start. If the song's first downbeat is not at frame 0, one bar of
  silence (constant tempo songs) or whole bars at the first beat's tempo (beat-map songs) come
  first, so the song's grid falls on Logic's bars: the first downbeat is then **bar 2**.
- Constant tempo (`meta.bpm`, `meta.beatFrame`): one tempo event. Beat maps (`meta.beats`): one
  tempo event per run of beats that a straight line fits within 2 ms (rendered maps jitter by a
  sample); fermatas get their own tempos.
- Logic stores tempos to 1e-4 bpm and places regions on 960-PPQ ticks. Each region goes on the
  tick at or before its frame and its audio gets the missing samples of silence in front (less
  than a tick), so it sounds exactly where PopRecord plays it.
- Notes (`piste.notes`, onsets only) last until the next note, at most one bar, minus 8 %.

## Known limits (of the writer)

- Track order is fixed by the writer: first instrument, first audio track, the other instrument
  tracks, then the other audio tracks.
- No mute, volume, pan, plugin, send or colour; no take folders or comps (each take is its own
  track; the comp is rendered as one region).
- Validated against Logic 12.0.1 by the writer's author; a later Logic may need new donor seeds
  upstream.
