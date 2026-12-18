# PopRecord

[![CI](https://github.com/yoda-jm/poprecord/actions/workflows/ci.yml/badge.svg)](https://github.com/yoda-jm/poprecord/actions/workflows/ci.yml)
[![License: AGPL v3](https://img.shields.io/badge/license-AGPL--3.0--or--later-blue.svg)](LICENSE)

**Record a choir from home, together.** PopRecord is a self-hosted web app for a vocal group:
each singer records their part at home, in the browser, over the same guides, and the group ends
up with one produced mix. No DAW to install, no files to e-mail around.

Website: <https://yoda-jm.github.io/poprecord/>

![The studio: guides, two validated voices and a take being comped](docs/images/studio.png)

> The interface is in English and French (the FR/EN button, or the browser's language). The
> tutorial videos are in French for now.

## What it does

- **Guides for everyone.** The admin uploads the guides of a song: the record, isolated voices,
  a piano part per voice, a click. Each singer gets a **personal monitor mix** (volume, mute,
  solo, pan per track, kept on their device).
- **Record in the browser.** A singer picks their name, adds the voice they sing and records
  takes over the whole song or a passage (punch-in with pre-roll, optional count-in and starting
  note). Takes are placed sample-exactly and **latency-compensated**: the latency of each
  microphone is measured acoustically.
- **Comp.** Choose the best passages from several takes with a click or a drag; equal-power
  cross-fades.
- **Validate.** The comp is bounced and sent; the others then hear that voice (muted by
  default) and the mixer can use it.
- **Bring your own DAW if you like.** Download a ready **Logic Pro project** (tempo, markers,
  guides, takes, comp), or export the takes (all starting at the song's start), fix them in any
  DAW and import the result back as a new take, re-aligned automatically.
- **Mix.** The mixer (a person or a script) pulls the validated voices through a token API,
  renders the main mix (`tools/mixer`: EQ, compression, multiband, limiter, reverbs, delay,
  doubles…) and pushes it back; everyone listens to it in the app.
- **Admin.** One page shows everyone's work in progress; singers are managed there.

Access is deliberately simple: one **group password** shared with the singers, an **admin
password** (or single-use admin links by e-mail), and an **API token** for scripts. It is
meant for a group of people who trust each other, not for strangers on the internet.

## Try it in two minutes

```bash
git clone https://github.com/yoda-jm/poprecord.git && cd poprecord
docker compose up -d --build
docker compose logs poprecord          # the generated passwords and API token are printed once
```

Open <http://localhost:8080>, then load the demo song (a three-voice round of "Frère Jacques"
with synthetic piano guides) with the API token from the log:

```bash
POPRECORD_URL=http://localhost:8080 POPRECORD_API_TOKEN=<token> python3 tools/demo.py --upload
```

Log in with the group password, pick a name and open the song. The microphone works on
`localhost`; anywhere else it needs HTTPS (see below).

## Run it for your group

1. A small server or VPS with Docker and a domain name pointing to it.
2. `cp .env.example .env`, set `POPRECORD_URL=https://your.domain` (and, if you want, your own
   passwords; otherwise they are generated on the first start).
3. `docker compose up -d`.
4. Put HTTPS in front of it: browsers only open the microphone on secure pages. With
   [Caddy](https://caddyserver.com/), the whole configuration is:

   ```
   your.domain {
       reverse_proxy localhost:8080
   }
   ```

5. Add your singers on the Admin page, then create your first song.

The audio, the configuration and the database each have their own folder (`/app/media`,
`/app/config`, `/app/data`): mount host folders there to keep the audio on a big disk or the
configuration with your other settings. Details, backups, updates and e-mail settings:
[docs/self-hosting.md](docs/self-hosting.md).

## Add a song

A song is a timeline, a list of voices, markers, guides and an optional tempo for the count-in.
Create it on the admin page (**Admin → Songs → + New song**: a title and the guide files),
then set its voices, markers, tempo and starting notes on the song's page. Or script it with the
command-line client and a small JSON spec:

```bash
python3 tools/poprecord.py create-project my-song/spec.json
```

See [docs/new-song.md](docs/new-song.md) for a walkthrough and the spec format.

## Mix

```bash
python3 tools/poprecord.py pull PROJECT pulled/                    # latest validated take of each voice
python3 -I tools/mixer/mix.py my-mixconf.py pulled/ out/           # see specs/04-mixer.md
python3 tools/poprecord.py push-mix PROJECT out/main.wav --notes "v3: ..."
```

The mixer needs numpy, soundfile and an ffmpeg built with the LV2 filter plus the
[Calf](https://calf-studio-gear.org/) plugins. It is optional: any mix made elsewhere can be
pushed the same way.

## Develop

Requirements: Node.js 24 or later (the server has no dependencies: type stripping and
`node:sqlite`), `flac` and `python3` for some features.

```bash
npm install
npm run dev          # API on :8080 (data in ./data, passwords "groupe"/"admin", token "dev") + Vite on :5174
npm test             # server end-to-end tests (temporary data folder)
npm run build        # typecheck + web build
npm run format       # Prettier
```

For phones on the LAN, set `POPRECORD_DEV_HOST`, `POPRECORD_DEV_HTTPS_CERT` and
`POPRECORD_DEV_HTTPS_KEY` in `.env` (the microphone needs HTTPS outside `localhost`).

```
apps/server   Node >= 24, no dependencies: API, media, static app
apps/web      React 19 + Vite: studio (timeline, mixer, recorder, comping), admin, settings
tools/        poprecord.py (API client), demo.py (demo song), mixer/ (main-mix engine)
specs/        data model and API, audio and timing, tools, mixer, Logic Pro export
site/         the project website (GitHub Pages)
deploy/       an example of a custom deployment (scripts/deploy-vibe.ts)
```

Contributions are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md). Security issues:
[SECURITY.md](SECURITY.md).

## Credits and license

PopRecord was written for a pop choir that wanted to keep singing together while apart.

The Logic Pro export uses [`logicx`](https://github.com/jonkubis/LogicProFormatWriter) by Jon
Kubis (MIT), vendored in `apps/server/src/logic/logicx`. Logic Pro's project format is not
documented by Apple: the export is tested with Logic Pro 12 and may need updates for later
versions. Logic Pro is a trademark of Apple Inc.; PopRecord is not affiliated with Apple.

PopRecord is free software under the [GNU Affero General Public License v3.0 or later](LICENSE):
if you run a modified version for others, you must offer them its source code.
