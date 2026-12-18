import { useEffect, useState } from "react";

import { lang, tr } from "../i18n";
/**
 * /tutos: the tutorial videos, a public page like the Logic lab. Everything shown comes from
 * /api/tutos (index.json in <data>/tutos), so publishing an episode needs no redeploy.
 */
interface Episode {
  n: number;
  title: string;
  /** "Ce que tu sauras faire" */
  goal?: string;
  /** file names under /api/tutos/ */
  video?: string;
  poster?: string;
  vtt?: string;
  duration?: string;
}
interface Part {
  id: string;
  title: string;
  episodes: number[];
}
interface Index {
  title?: string;
  intro?: string;
  note?: string;
  parts?: Part[];
  episodes: Episode[];
}

const media = (f: string) => `/api/tutos/${encodeURIComponent(f)}`;
const link = (n: number) => `${location.origin}/tutos#ep${n}`;

function EpisodeCard({ e }: { e: Episode }) {
  const [copied, setCopied] = useState(false);
  const ready = !!e.video;
  return (
    <article id={`ep${e.n}`} className={`card tuto ${ready ? "ready" : "soon"}`}>
      <header className="tuto-head">
        <span className="tuto-n">{e.n}</span>
        <div className="tuto-title">
          <h3>{e.title}</h3>
          {e.goal && <p className="tuto-goal">{e.goal}</p>}
        </div>
        <span className="tuto-meta">
          {ready ? (e.duration ?? "") : tr("bientôt")}
          {ready && (
            <button
              className="btn small ghost"
              title={tr("Copier le lien direct vers cet épisode (pour l'envoyer sur WhatsApp…)")}
              onClick={() => {
                void navigator.clipboard?.writeText(link(e.n)).then(() => {
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1500);
                });
              }}
            >
              {copied ? tr("✓ copié") : tr("🔗 lien")}
            </button>
          )}
        </span>
      </header>
      {ready && (
        <video
          controls
          preload="none"
          playsInline
          poster={e.poster ? media(e.poster) : undefined}
          src={media(e.video!)}
        >
          {e.vtt && (
            <track
              kind="subtitles"
              srcLang="fr"
              label={tr("Français")}
              src={media(e.vtt)}
              default
            />
          )}
        </video>
      )}
    </article>
  );
}

export function Tutos() {
  const [idx, setIdx] = useState<Index | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/tutos")
      .then((r) =>
        r.ok ? r.json() : Promise.reject(new Error(tr("Erreur {status}", { status: r.status }))),
      )
      .then(
        (d: Index) => setIdx(d),
        (e: Error) => setErr(e.message),
      );
  }, []);
  // the list arrives after the page: go to #epN once it is there
  useEffect(() => {
    if (!idx || !location.hash.startsWith("#ep")) return;
    document.getElementById(location.hash.slice(1))?.scrollIntoView({ block: "start" });
  }, [idx]);
  const eps = [...(idx?.episodes ?? [])].sort((a, b) => a.n - b.n);
  const parts: Part[] = idx?.parts?.length
    ? idx.parts
    : [{ id: "tous", title: tr("Épisodes"), episodes: eps.map((e) => e.n) }];
  const ready = eps.filter((e) => e.video).length;
  return (
    <div className="app">
      <header className="app-head">
        <a className="brand" href="/">
          PopRecord
        </a>
      </header>
      <main>
        <div className="screen tutos">
          <h1>{idx?.title ?? tr("Tutos PopRecord")}</h1>
          {lang === "en" && (
            <p className="tutos-intro">
              <strong>{tr("Les vidéos sont en français pour l'instant.")}</strong>
            </p>
          )}
          {idx?.intro && <p className="tutos-intro">{idx.intro}</p>}
          {idx && (
            <p className="muted small">
              {ready} {tr("épisode")}
              {ready > 1 ? "s" : ""} {tr("en ligne sur")} {eps.length}
              {idx.note ? ` · ${idx.note}` : ""}
            </p>
          )}
          {err && <div className="card error">{err}</div>}
          {!idx && !err && <p className="muted">{tr("Chargement…")}</p>}
          {idx &&
            parts.map((p) => (
              <section key={p.id} id={p.id} className="tutos-part">
                <h2>{p.title}</h2>
                <div className="tutos-grid">
                  {p.episodes
                    .map((n) => eps.find((e) => e.n === n))
                    .filter((e): e is Episode => !!e)
                    .map((e) => (
                      <EpisodeCard key={e.n} e={e} />
                    ))}
                </div>
              </section>
            ))}
        </div>
      </main>
    </div>
  );
}
