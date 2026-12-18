import { PasswordInput } from "./PasswordInput";
import { useEffect, useState } from "react";
import { api, type Me, type ProjectCard, type ProjectFull, type Singer } from "../api";
import { fgFor } from "./Studio";
import { AdminLinkAsk, useMagicLink } from "./AdminLink";

import { locale, tr } from "../i18n";
/** Admin: raise the session, singers, everyone's work in progress per song. */
export function Admin({ me, onChange }: { me: Me; onChange: () => void }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const magic = useMagicLink();
  if (!me.admin)
    return (
      <div className="screen narrow">
        <h1>{tr("Admin")}</h1>
        {magic && (
          <div className="card form">
            <AdminLinkAsk singerId={me.singer?.admin ? me.singer.id : undefined} />
          </div>
        )}
        {magic && <p className="muted small">{tr("Ou avec le mot de passe admin :")}</p>}
        <form
          className="card form"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api.admin(pw);
              onChange();
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          <label>
            {tr("Mot de passe admin")}
            <PasswordInput value={pw} onChange={(e) => setPw(e.target.value)} autoFocus />
          </label>
          {err && <div className="error-text">{err}</div>}
          <button className="btn accent">{tr("Entrer")}</button>
        </form>
      </div>
    );
  return <AdminHome />;
}

function AdminHome() {
  const [singers, setSingers] = useState<Singer[]>([]);
  const [projects, setProjects] = useState<ProjectCard[]>([]);
  const [details, setDetails] = useState<Record<string, ProjectFull>>({});
  const [err, setErr] = useState("");
  const [newName, setNewName] = useState("");
  const [newColor, setNewColor] = useState("#58c93a");
  const load = async () => {
    try {
      const [s, p] = await Promise.all([api.singers(), api.projects()]);
      setSingers(s.singers);
      setProjects(p.projects);
      const d: Record<string, ProjectFull> = {};
      for (const x of p.projects) d[x.id] = await api.project(x.id);
      setDetails(d);
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const when = (t: number) =>
    new Date(t).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
  return (
    <div className="screen">
      <h1>{tr("Admin")}</h1>
      {err && <div className="card error">{err}</div>}
      <h2>{tr("Chansons")}</h2>
      <div className="card">
        <ul className="plain songs">
          {projects.map((p) => (
            <li key={p.id} className="row">
              <a href={`#/admin/songs/${p.id}`} className="btn small">
                {tr("Modifier")}
              </a>
              <a href={`#/p/${p.id}`}>{p.title}</a>
              <span className="muted small">
                {p.meta.pistes.length} {tr("voix ·")} {Math.round(p.frames / p.sampleRate / 6) / 10}{" "}
                {tr("min")}
                {p.archived ? tr(" · archivée") : ""}
              </span>
            </li>
          ))}
        </ul>
        <a href="#/admin/songs/new" className="btn accent">
          {tr("+ Nouvelle chanson")}
        </a>
      </div>
      <h2>{tr("Travaux en cours")}</h2>
      {projects
        .filter((p) => !p.archived)
        .map((p) => {
          const d = details[p.id];
          return (
            <div key={p.id} className="card">
              <h2>
                <a href={`#/p/${p.id}`}>{p.title}</a>
              </h2>
              {!d ? (
                <p className="muted">…</p>
              ) : d.tracks.length === 0 ? (
                <p className="muted">{tr("Aucune piste.")}</p>
              ) : (
                <div className="table-wrap">
                  <table className="table">
                    <thead>
                      <tr>
                        <th>{tr("Nom")}</th>
                        <th>{tr("Voix")}</th>
                        <th>{tr("Prises")}</th>
                        <th>{tr("Comp")}</th>
                        <th>{tr("Validée")}</th>
                        <th>{tr("Dernière activité")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {d.tracks.map((t) => {
                        const v = t.versions[t.versions.length - 1];
                        return (
                          <tr key={t.id}>
                            <td>{t.singer.name}</td>
                            <td>{p.meta.pistes.find((x) => x.id === t.piste)?.name ?? t.piste}</td>
                            <td>{t.takes?.length ?? "–"}</td>
                            <td>
                              {t.comp.segments.length
                                ? tr("{length} morceau(x)", { length: t.comp.segments.length })
                                : "vide"}
                            </td>
                            <td>
                              {v
                                ? `v${v.n}${t.updatedAt > v.createdAt ? tr(" (modifiée depuis)") : ""}`
                                : "non"}
                            </td>
                            <td>{when(t.updatedAt)}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
              {d && d.mixes.length > 0 && (
                <p className="muted small">
                  {tr("Mix principal : v")}
                  {d.mixes[d.mixes.length - 1]!.n} {tr("du")}{" "}
                  {when(d.mixes[d.mixes.length - 1]!.createdAt)}
                </p>
              )}
            </div>
          );
        })}
      <h2>{tr("Chanteurs")}</h2>
      <div className="card">
        <ul className="plain singers">
          {singers.map((s) => (
            <li key={s.id} className="row">
              <input
                type="color"
                value={s.color}
                title={tr("Couleur du chanteur")}
                onChange={async (e) => {
                  const color = e.target.value;
                  setSingers((l) => l.map((x) => (x.id === s.id ? { ...x, color } : x)));
                  try {
                    await api.patchSinger(s.id, { color });
                  } catch (x) {
                    setErr((x as Error).message);
                  }
                }}
              />
              <span className="who-chip" style={{ background: s.color, color: fgFor(s.color) }}>
                {s.name}
              </span>
              <label
                className="row nowrap small"
                title={tr(
                  "Voit les prises de tout le monde ; choisir ce nom demande le mot de passe admin",
                )}
              >
                <input
                  type="checkbox"
                  checked={!!s.admin}
                  onChange={async (e) => {
                    try {
                      await api.patchSinger(s.id, { admin: e.target.checked });
                      await load();
                    } catch (x) {
                      setErr((x as Error).message);
                    }
                  }}
                />
                {tr("admin")}
              </label>
              <button
                className="btn small"
                onClick={async () => {
                  const name = window.prompt(tr("Nouveau nom"), s.name);
                  if (!name) return;
                  try {
                    await api.patchSinger(s.id, { name });
                    await load();
                  } catch (x) {
                    setErr((x as Error).message);
                  }
                }}
              >
                {tr("Renommer")}
              </button>
              <button
                className="btn small danger"
                onClick={async () => {
                  try {
                    await api.deleteSinger(s.id);
                    await load();
                  } catch (x) {
                    setErr((x as Error).message);
                  }
                }}
              >
                {tr("Supprimer")}
              </button>
            </li>
          ))}
        </ul>
        <form
          className="row"
          onSubmit={async (e) => {
            e.preventDefault();
            try {
              await api.addSinger(newName.trim(), newColor);
              setNewName("");
              await load();
            } catch (x) {
              setErr((x as Error).message);
            }
          }}
        >
          <input type="color" value={newColor} onChange={(e) => setNewColor(e.target.value)} />
          <input
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            placeholder={tr("Prénom")}
            maxLength={40}
          />
          <button className="btn small accent" disabled={newName.trim().length < 2}>
            {tr("Ajouter")}
          </button>
        </form>
      </div>
    </div>
  );
}
