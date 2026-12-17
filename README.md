# PopRecord

A web app for a vocal group to record a song **each at home, concurrently**, and end up with one
produced mix:

- everyone hears the guides (record, isolated voices, piano per voice, click) in a **personal
  monitor mix** (volume, mute, solo, pan per track, kept on the device);
- they pick their name, add the voice of the arrangement they sing ("voix"), and record takes over
  the whole song or a selected passage (punch-in with pre-roll and optional count-in); takes are
  placed sample-exactly and **latency-compensated** (measured acoustically per microphone);
- they **comp**: choose passages from their takes (click a take to use it for that segment, drag on
  a take to use it for the dragged range), with equal-power cross-fades;
- they can download a ready **Logic Pro project** (`.logicx`: tempo, markers, guides, takes, comp,
  notes as MIDI; written on the server, see `specs/05-logic.md`), or **export** all their takes of a voice (every file starts at the song's start, so a DAW
  such as Logic Pro lines them up), correct them there (pitch...), and **import** the flattened
  result back as a new take (re-aligned automatically against their comp);
- when happy they **validate**: the comp is bounced and sent; others then see that voice (muted by
  default) and the mixer can use it;
- the **mixer** (a person or an agent) pulls the validated voices through a token API, renders the
  main mix with `tools/mixer` (EQ, compressors, multiband, limiter, reverbs, delay, doubles…) and
  pushes it back; everyone can listen to it in the app;
- the **admin** sees everyone's work in progress.

UI in French, code and docs in English. The repository holds no audio, no names, no song titles:
songs, takes and mixes live in the server's data folder; per-song specs and mix settings live with
the song, outside this repo.

## Layout

```
apps/server   Node >= 24, no dependencies (type stripping, node:sqlite): API, media, static app
apps/web      React 19 + Vite 7: studio (timeline, mixer, recorder, comping), admin, settings
tools/        poprecord.py (API client: create projects, seed takes, pull, push mixes)
tools/mixer   main-mix engine (Python + ffmpeg LV2 host + Calf plugins)
deploy/       Dockerfile for the platform
scripts/      dev.ts (local server + Vite), deploy-vibe.ts (manifest platform deployment)
specs/        model, audio/time, tools, mixer
```

## Develop

```bash
npm install
npm run dev          # API on :8080 (data in ./data, passwords "groupe"/"admin", token "dev") + Vite on :5174
npm test             # server end-to-end test (temporary data folder)
npm run build        # typecheck + web build
```

The microphone needs HTTPS except on `localhost`: for phones on the LAN set
`POPRECORD_DEV_HOST`, `POPRECORD_DEV_HTTPS_CERT` and `POPRECORD_DEV_HTTPS_KEY` in `.env`.

## Deploy (manifest platform)

`npm run deploy:vibe` — see the header of `scripts/deploy-vibe.ts`. Settings in `.env`:
`POPRECORD_VIBE_HOST`, `POPRECORD_VIBE_ROOT`, `POPRECORD_VIBE_DOMAIN`; the group password, the
admin password and the API token are generated into `.env` on the first deploy (only their hashes
reach the server, in `<data>/config.json`). Data survives redeploys (platform data store).

## A new song

Write a spec (title, duration, voices, markers, guides, optional existing takes and mixes) next
to the song's files and run `python tools/poprecord.py create-project spec.json` (format in
`specs/03-tools.md`). Guides must be on the song's timeline (sample 0 = song start).

## Mix

```bash
python tools/poprecord.py pull PROJECT pulled/                    # latest validated version of each track
python -I tools/mixer/mix.py song-mixconf.py pulled/ out/          # see specs/04-mixer.md
python tools/poprecord.py push-mix PROJECT out/main.wav --notes "v3: ..." --versions $(jq -r '.versions|join(",")' out/mix.json)
```
