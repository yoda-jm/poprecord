import { useEffect, useState } from "react";

/** One episode of the tutorial series; `video` (and `poster`, `vtt`) are file names under /api/tutos/. */
interface Episode {
  n: number;
  title: string;
  summary?: string;
  video?: string;
  poster?: string;
  vtt?: string;
  duration?: string;
}

const media = (f: string) => `/api/tutos/${encodeURIComponent(f)}`;

/** /tutos: the tutorial videos (public page, like the Logic lab), listed from /api/tutos. */
export function Tutos() {
  const [eps, setEps] = useState<Episode[] | null>(null);
  const [intro, setIntro] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/tutos")
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Erreur ${r.status}`))))
      .then(
        (d: { episodes: Episode[]; intro?: string }) => {
          setEps([...d.episodes].sort((a, b) => a.n - b.n));
          setIntro(d.intro ?? "");
        },
        (e: Error) => setErr(e.message),
      );
  }, []);
  const ready = (eps ?? []).filter((e) => e.video);
  const soon = (eps ?? []).filter((e) => !e.video);
  return (
    <div className="app">
      <header className="app-head">
        <a className="brand" href="/">
          PopRecord
        </a>
      </header>
      <main>
        <div className="screen narrow tutos">
          <h1>Tutos PopRecord</h1>
          {intro && <p className="muted">{intro}</p>}
          {err && <div className="card error">{err}</div>}
          {!eps && !err && <p className="muted">Chargement…</p>}
          {ready.map((e) => (
            <section key={e.n} className="card tuto">
              <h2>
                Épisode {e.n} · {e.title}
                {e.duration && <span className="muted small"> · {e.duration}</span>}
              </h2>
              <video
                controls
                preload="metadata"
                playsInline
                poster={e.poster ? media(e.poster) : undefined}
                src={media(e.video!)}
              >
                {e.vtt && (
                  <track
                    kind="subtitles"
                    srcLang="fr"
                    label="Français"
                    src={media(e.vtt)}
                    default
                  />
                )}
              </video>
              {e.summary && <p className="muted small">{e.summary}</p>}
            </section>
          ))}
          {soon.length > 0 && (
            <section className="card">
              <h2>À venir</h2>
              <ol className="tuto-soon">
                {soon.map((e) => (
                  <li key={e.n} value={e.n}>
                    {e.title}
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}
