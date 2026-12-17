# 04 — Main mix

`python -I tools/mixer/mix.py CONFIG.py PULL_DIR OUT_DIR` renders the main mix from the pulled
validated versions. The config module (kept with the song) defines `CONFIG`; see
`tools/mixer/example_config.py`.

- `track(t, i, n)` → chain settings for a manifest track (`t` has singer, piste, label…; `i`/`n` =
  its index/count among the tracks of the same voice, to spread doubles), or `None` to leave it out:
  `pan`, `lev` (dB vs the section), `hp` (Hz), `eq` (RBJ bands `('peak', f, dB, q)`, `('hshelf'|'lshelf', f, dB)`),
  `ds` (de-esser split/peak Hz), `lead` (the section's lead: delay source, centre doubles), `denoise`.
- `section_of_piste` maps each voice to a section; `sections[name]`: `window` (s, analysis and
  loudness), `part_db`, `lufs` (target; the main section drives the master, the others get a bus
  gain), `width` (mid/side), `room`, `hall` or `hall_auto` [(t, dB)], `hall_lead`, `delay`
  {`d`, `fb`, `auto` [(t, dB or None)]}, `doubles` (ADT), `crush` (parallel compressed + saturated
  bus, dB), `swell` {`a`, `b` (source span), `start`, `end`, `db`}.
- `eq_match` {`file`, `ref_s`, `window`, `amount`, `clamp`, `lo`, `hi`}: half the reference's tonal
  balance, tone only.
- `extras` {name: {`file`, `seg`, `at`, `ref_window`, `db`}}: e.g. a drum hit from the record.
- `master` {`main`, `glue_off`, `glue_ratio`, `glue_att`, `glue_rel`, `mb_off`, `ceiling`}.
- `outputs` {name: {`extras`: [...]}} → `OUT_DIR/<name>.wav`, plus `report.txt` (levels, wet/dry,
  stage gains, limiter reduction, loudness) and `mix.json` (the version ids used, for `push-mix`).

Requirements: ffmpeg built with LV2, Calf plugins, Python with numpy, scipy, soundfile, librosa.
