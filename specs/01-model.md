# 01 — Model and access

## Entities

| Entity  | What                                                                                                                                                                                                                                                                                                                                                             | Visible to                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| singer  | a person, with a colour; the admin keeps the list, each singer picks their name                                                                                                                                                                                                                                                                                  | everyone (names list)                    |
| project | a song: timeline (`frames` at `sampleRate`), voices of the arrangement (`meta.pistes`), markers, optional tempo for count-in, optional `meta.bonusFrom` (start of the optional part: still recordable, drawn hatched with a "BONUS" tag); the studio has a whole-song overview strip over the ruler (drag the window to scroll, click to jump) and a zoom slider | everyone                                 |
| ref     | reference track uploaded by the admin/mixer: record, isolated voices, piano per voice, click; starts at `startFrame`                                                                                                                                                                                                                                             | everyone                                 |
| track   | one singer × one voice (+ optional label, e.g. "octave below"); holds takes and a comp                                                                                                                                                                                                                                                                           | owner, admin; others only once validated |
| take    | a recording, an imported file or a copy of a passage of the comp (`source` rec/import/seed/copy), (mono 24-bit WAV at the project rate) placed at `startFrame`                                                                                                                                                                                                   | owner, admin                             |
| comp    | `{segments: [{take, start, end}], fadeMs}` on the project timeline                                                                                                                                                                                                                                                                                               | owner, admin                             |
| version | a validated bounce of the comp (whole timeline from frame 0) + the comp snapshot; can be revoked                                                                                                                                                                                                                                                                 | everyone                                 |
| mix     | a main mix pushed by the mixer, with the version ids it used                                                                                                                                                                                                                                                                                                     | everyone                                 |

A singer may have several tracks, also on the same voice (doubles). Several singers may sing the
same voice. Validating sends the current comp; editing afterwards marks the track "modified since
validation" until the next validation.

## Access

- One **group password** opens a session (cookie, 120 days); the singer then picks their name in
  the list (the admin adds names and sets colours). No per-person password: the group is trusted.
- The **admin password** (at login or from the Admin page) raises the session to admin: every
  track with its takes and comp (work in progress), names management, project changes.
- A singer can be flagged **admin** (Admin page, or `PATCH /api/singers/:id {admin}`): picking that
  name takes the admin password once (`POST /api/me/singer {id, password}`), which raises the session;
  so nobody else can pick an admin's name to see everyone's takes.
- The **API token** (bearer) has admin rights; used by `tools/poprecord.py` and the mixer.
- Secrets are stored hashed in `<data>/config.json` (scrypt for passwords, SHA-256 for the token).

## Storage

`<data>/poprecord.db` (SQLite, WAL) and `<data>/media/<project>/{refs,takes,versions,mixes}/<id>.wav`.
Media URLs are immutable (new id per file) and cached by browsers.

## API (JSON unless noted; uploads are raw request bodies)

```
POST /api/login {password}            POST /api/logout          GET /api/me
POST /api/admin {password}            POST|DELETE /api/me/singer {id | name}
GET  /api/singers                     POST /api/singers {name} (admin)   PATCH|DELETE /api/singers/:id (admin)
GET  /api/projects                    POST /api/projects {title, sampleRate, frames, meta} (admin)
GET  /api/projects/:id                PATCH /api/projects/:id {title, frames, meta, archived, sort} (admin)
POST /api/projects/:id/refs?name&kind&startFrame&gainDb&muted&sort  <- WAV (admin)
PATCH|DELETE /api/refs/:id (admin)
POST /api/projects/:id/tracks {piste, label, singerId (admin)}
PATCH /api/tracks/:id {comp, piste, label}    DELETE /api/tracks/:id
POST /api/tracks/:id/takes?startFrame&latencyMs&source&label  <- WAV mono 24-bit
PATCH /api/takes/:id {startFrame, label}      DELETE /api/takes/:id
POST /api/tracks/:id/versions?note  <- WAV mono 24-bit (the bounced comp)     DELETE /api/versions/:id
GET  /api/tracks/:id/export   -> ZIP: takes padded to start at frame 0, latest version, guides, LISEZMOI.txt
GET  /api/projects/:id/stems  -> ZIP for every singer: guides, latest validated version of each track, last mix, all from frame 0
GET  /api/tracks/:id/export?format=logic, GET /api/projects/:id/logic -> zipped Logic Pro project (specs/05-logic.md)
POST /api/projects/:id/mixes?notes&versions  <- WAV (admin)    DELETE /api/mixes/:id (admin)
GET  /api/media/{ref,take,version,mix}/:id   (Range supported; ?download=1 saves it under a readable name)
```
