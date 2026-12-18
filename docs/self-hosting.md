# Self-hosting PopRecord

PopRecord is one container: a Node.js server that serves the API, the media and the web app,
with an SQLite database and the audio files in one data folder.

## Requirements

- A Linux server (a small VPS is enough) with Docker and Docker Compose.
- A domain name, and HTTPS in front of the app: browsers only give the microphone to secure
  pages (`localhost` excepted).
- Disk space for the audio. Takes are mono 24-bit WAV at the song's rate: about **8.6 MB per
  minute** at 48 kHz. A 4-minute song with 20 singers doing 5 takes each is around 3.5 GB, plus
  the validated versions, the guides and the mixes. Listening copies in FLAC are made on demand.

## Install

```bash
git clone https://github.com/yoda-jm/poprecord.git && cd poprecord
cp .env.example .env        # then edit it
docker compose up -d --build
docker compose logs poprecord
```

The image can also be pulled instead of built: `ghcr.io/yoda-jm/poprecord:latest` (or a version
tag), as in `compose.yaml`.

## Folders

The container keeps its state in three places, each of which can be a Docker volume or a folder
of the host:

| In the container | Set by             | What                                                                    |
| ---------------- | ------------------ | ----------------------------------------------------------------------- |
| `/app/data`      | `POPRECORD_DATA`   | SQLite database, tutorial videos, Logic lab files.                      |
| `/app/media`     | `POPRECORD_MEDIA`  | The audio: guides, takes, validated voices, mixes. By far the largest.  |
| `/app/config`    | `POPRECORD_CONFIG` | `config.json`: hashed passwords and token, public URL, e-mail settings. |

`compose.yaml` mounts all three. Without `POPRECORD_MEDIA` and `POPRECORD_CONFIG`, the audio and
`config.json` simply live in the data folder (`<data>/media`, `<data>/config.json`).

To keep the audio on another disk, or the configuration with your other server settings, use
host folders:

```yaml
volumes:
  - poprecord-data:/app/data
  - /srv/choir-audio:/app/media
  - ./config:/app/config
```

The server runs as uid/gid 1000: give it the folders first (`sudo chown -R 1000:1000
/srv/choir-audio ./config`). `POPRECORD_CONFIG` may also name the file itself
(`/app/config/poprecord.json`).

The configuration may be mounted **read-only** (`./config:/app/config:ro`) once `config.json`
has been written: the server reads it, and settings given in the environment then apply in
memory only, for that run.

## Settings

Everything goes in `.env` (read by `compose.yaml`) or in the container's environment. At each
start the server writes the settings it finds into `<data>/config.json`, hashing the passwords
and the token; values not given keep what `config.json` already holds.

| Variable                                                                                            | What                                                                                                                 |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `POPRECORD_GROUP_PASSWORD`                                                                          | Shared password for the singers.                                                                                     |
| `POPRECORD_ADMIN_PASSWORD`                                                                          | Admin password.                                                                                                      |
| `POPRECORD_API_TOKEN`                                                                               | Bearer token for `tools/poprecord.py` and the mixer (admin rights).                                                  |
| `POPRECORD_URL`                                                                                     | Public `https://` address; used by the tools and in e-mailed links.                                                  |
| `POPRECORD_PORT`                                                                                    | Host port in `compose.yaml` (default 8080).                                                                          |
| `POPRECORD_ADMIN_EMAILS`                                                                            | Admins who may receive a single-use admin link: `Name=address,address`. `Name` is the admin's name in the app.       |
| `POPRECORD_MAIL_HOST`, `_PORT`, `_FROM`, `_FROM_NAME`, `_USER`, `_PASS`, `_STARTTLS`, `_TLS_VERIFY` | SMTP relay for those links.                                                                                          |
| `POPRECORD_LOGIC_LAB`                                                                               | `off` (default), `key` or `open`: the Logic Pro test lab at `/debug/logicx`, for people working on the Logic export. |

**Secrets in files.** Each variable can be read from a file instead, as with Docker secrets:
`POPRECORD_GROUP_PASSWORD_FILE=/run/secrets/group_password` (the file's content, trimmed).

**First start.** If no password is set anywhere, the server generates the group password, the
admin password and the API token, and prints them once in the log. Only their hashes are kept:
note them down. To change one later, set it in `.env` and restart; you may then remove it from
`.env`.

## HTTPS

Any reverse proxy works. With Caddy (automatic certificates):

```
choir.example.org {
    reverse_proxy localhost:8080
}
```

Uploads can be large (a long take is tens of megabytes): if your proxy limits request bodies,
allow at least 600 MB, and do not time out slow uploads.

## Backups

All the state is in the three folders above:

- `poprecord.db` (+ `-wal`, `-shm`) in the data folder: SQLite database (songs, singers, takes,
  comps, versions);
- `tutos/` in the data folder: the tutorial videos, if you publish some;
- the media folder: the audio files (never modified once written, so an incremental copy such as
  `rsync` is cheap);
- `config.json`: hashed secrets and settings.

Back up the whole folder, ideally with the container stopped, or use `sqlite3 poprecord.db
".backup backup.db"` for a consistent copy of the database while it runs.

## Updating

```bash
git pull
docker compose up -d --build     # or: docker compose pull && docker compose up -d
```

The database schema is migrated automatically at start-up.

## Tutorial videos

The `/tutos` page shows the videos described by `<data>/tutos/index.json`; the files sit next to
it and are served at `/api/tutos/<file>`. An admin (or the API token) uploads a file with
`PUT /api/tutos/<name>.<ext>`. Format of `index.json`:

```json
{
  "title": "Tutorials",
  "intro": "Short videos, one minute each.",
  "parts": [{ "id": "singers", "title": "For singers", "episodes": [1, 2] }],
  "episodes": [
    {
      "n": 1,
      "title": "Log in",
      "goal": "Open the app on your phone",
      "video": "ep1.mp4",
      "poster": "ep1.jpg",
      "vtt": "ep1.vtt",
      "duration": "1:02"
    }
  ]
}
```

## A custom deployment

`scripts/deploy-vibe.ts` (`npm run deploy:vibe`) is the script used for the original group's
server: it builds the app, copies it over SSH to a self-made Docker platform and writes
`config.json` there. It is kept as an example; the Docker setup above is the supported way.
