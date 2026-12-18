import { useEffect, useState } from "react";
import { api, type Me, type ProjectCard } from "../api";
import { fmtTime } from "./TimeCanvas";

import { tr } from "../i18n";
export function Projects({ me }: { me: Me }) {
  const [list, setList] = useState<ProjectCard[] | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api.projects().then(
      (r) => setList(r.projects),
      (e: Error) => setErr(e.message),
    );
  }, []);
  if (err)
    return (
      <div className="screen">
        <div className="card error">{err}</div>
      </div>
    );
  if (!list) return <div className="screen">{tr("Chargement…")}</div>;
  return (
    <div className="screen">
      <h1>{tr("Morceaux")}</h1>
      {list.length === 0 && <p className="muted">{tr("Aucun morceau pour l'instant.")}</p>}
      <div className="grid">
        {list.map((p) => (
          <a key={p.id} className="card project" href={`#/p/${p.id}`}>
            <h2>{p.title}</h2>
            <div className="muted">
              {fmtTime(p.frames, p.sampleRate)} · {p.meta.pistes.length} {tr("voix ·")} {p.tracks}{" "}
              {tr("piste")}
              {p.tracks > 1 ? "s" : ""}
              {p.lastMix ? tr(" · mix v{lastMix}", { lastMix: p.lastMix }) : ""}
              {p.archived ? tr(" · archivé") : ""}
            </div>
          </a>
        ))}
      </div>
      {me.admin && (
        <p className="muted small">
          <a href="#/admin/songs/new">{tr("+ Nouvelle chanson")}</a>
        </p>
      )}
    </div>
  );
}
