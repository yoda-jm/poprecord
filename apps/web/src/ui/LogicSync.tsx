/**
 * Keeping a Logic Pro project in step with the song (specs/05-logic.md):
 * - LogicChanges: the voices validated since my last Logic download, as a small Logic project to
 *   bring into the one already worked on (File > Import > Logic Projects);
 * - LogicImportModal: the voices exported from Logic (Flex Pitch...), each matched by its name to a
 *   track and imported as a new take of it.
 */
import { useEffect, useMemo, useState } from "react";
import { api, type Meta, type Track } from "../api";
import { locale, tr, tServer } from "../i18n";
import { Modal } from "./Modal";

type Changes = Awaited<ReturnType<typeof api.logicChanges>>;

const fmtDate = (ms: number) =>
  new Date(ms).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });

export function LogicChanges({ pid }: { pid: string }) {
  const [c, setC] = useState<Changes | null>(null);
  const [after, setAfter] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    const ms = after ? new Date(after).getTime() : undefined;
    api.logicChanges(pid, ms).then(setC, (x: Error) => setErr(tServer(x.message)));
  }, [pid, after]);
  if (err) return <p className="muted">{err}</p>;
  if (!c) return null;
  const href = c.since?.id
    ? `/api/projects/${pid}/logic?since=${c.since.id}`
    : c.since
      ? `/api/projects/${pid}/logic?after=${c.since.at}`
      : null;
  return (
    <div className="logic-changes">
      <h3>{tr("Projet Logic déjà en cours")}</h3>
      {c.last && !after ? (
        <p className="muted">
          {tr("Ton dernier projet Logic de ce morceau : le {date}.", { date: fmtDate(c.last.at) })}
        </p>
      ) : (
        <label className="muted">
          {c.last
            ? tr("Voix changées depuis le")
            : tr("Pas encore de projet Logic téléchargé par toi ici. Voix changées depuis le")}{" "}
          <input type="datetime-local" value={after} onChange={(e) => setAfter(e.target.value)} />
        </label>
      )}
      {c.since &&
        (c.changed.length ? (
          <>
            <ul>
              {c.changed.map((x) => (
                <li key={x.trackId}>
                  {x.name}{" "}
                  {x.was
                    ? tr("(v{was} → v{n})", { was: x.was, n: x.n })
                    : tr("(nouvelle, v{n})", { n: x.n })}
                </li>
              ))}
            </ul>
            <a className="btn" href={href!} download>
              {tr("⤓ Seulement ces voix (projet Logic)")}
            </a>
            <p className="muted">
              {tr(
                "Dans ton projet : Fichier > Importer > Projets Logic (File > Import > Logic Projects), choisis ce projet, coche les pistes, puis Ajouter (Add). Tes réglages, effets et Flex Pitch ne bougent pas. Sauvegarde une copie de ton projet avant.",
              )}
            </p>
          </>
        ) : (
          <p className="muted">{tr("Aucune voix validée n'a changé depuis.")}</p>
        ))}
    </div>
  );
}

const norm = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();

/**
 * How well a Logic export's file name fits a track: its Logic track name ("Soprano - Alice"), else
 * the singer and the voice, else the singer alone when they have one track. 0 = not this track.
 */
export function matchScore(
  file: string,
  t: Track,
  tracks: Track[],
  logicName: (t: Track) => string,
  pisteName: (t: Track) => string,
): number {
  const f = ` ${norm(file.replace(/\.[^.]+$/, ""))} `;
  const has = (x: string) => !!norm(x) && f.includes(` ${norm(x)} `);
  const sc = has(logicName(t))
    ? 1000 + logicName(t).length
    : has(t.singer.name) && has(pisteName(t))
      ? 500 + pisteName(t).length + (t.label && has(t.label) ? 50 : 0)
      : has(t.singer.name) && tracks.filter((x) => x.singer.id === t.singer.id).length === 1
        ? 100
        : 0;
  // between look-alikes (same singer, same voice), the one with a validated version is in Logic
  return sc && sc + (t.versions.length ? 1 : 0);
}

/** Each file's best track, each track used once (look-alikes go to the next equally good one). */
export function matchFiles(
  files: string[],
  tracks: Track[],
  logicName: (t: Track) => string,
  pisteName: (t: Track) => string,
): (Track | null)[] {
  const used = new Set<string>();
  return files.map((f) => {
    let best: Track | null = null;
    let score = 0;
    for (const t of tracks) {
      if (used.has(t.id)) continue;
      const sc = matchScore(f, t, tracks, logicName, pisteName);
      if (sc > score) [best, score] = [t, sc];
    }
    if (best) used.add(best.id);
    return best;
  });
}

export function LogicImportModal(p: {
  files: File[];
  tracks: Track[];
  logicName: (t: Track) => string;
  pisteName: (t: Track) => string;
  onClose: () => void;
  onImport: (
    pairs: { file: File; track: Track }[],
    onRow: (i: number, r: { ok: boolean; text: string }) => void,
  ) => Promise<void>;
}) {
  const [pick, setPick] = useState<string[]>(() =>
    matchFiles(
      p.files.map((f) => f.name),
      p.tracks,
      p.logicName,
      p.pisteName,
    ).map((t) => t?.id ?? ""),
  );
  const [rows, setRows] = useState<Record<number, { ok: boolean; text: string }>>({});
  const [busy, setBusy] = useState(false);
  const dup = useMemo(() => {
    const seen = new Set<string>();
    return pick.some((id) => !!id && (seen.has(id) || !seen.add(id)));
  }, [pick]);
  const chosen = pick.flatMap((id, i) => {
    const t = p.tracks.find((x) => x.id === id);
    return t ? [{ i, file: p.files[i]!, track: t }] : [];
  });
  const done = Object.keys(rows).length > 0 && !busy;
  return (
    <Modal title={tr("Importer des voix exportées de Logic")} onClose={() => !busy && p.onClose()}>
      <p className="muted">
        {tr(
          "Chaque fichier devient une nouvelle prise de la voix choisie, calée sur son montage et utilisée partout dans le comp. Les prises d'origine sont gardées. Vérifie à l'oreille, puis valide chaque voix.",
        )}
      </p>
      <table className="logic-import">
        <tbody>
          {p.files.map((f, i) => (
            <tr key={i}>
              <td>{f.name}</td>
              <td>
                <select
                  value={pick[i]}
                  disabled={busy || done}
                  onChange={(e) => setPick((x) => x.map((v, j) => (j === i ? e.target.value : v)))}
                >
                  <option value="">{tr("— ne pas importer —")}</option>
                  {p.tracks.map((t) => (
                    <option key={t.id} value={t.id}>
                      {p.logicName(t)}
                    </option>
                  ))}
                </select>
              </td>
              <td className={rows[i] ? (rows[i]!.ok ? "ok" : "err") : "muted"}>
                {rows[i]?.text ?? ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {dup && <p className="err">{tr("Deux fichiers vont sur la même voix : choisis-en un.")}</p>}
      <div className="row">
        <button className="btn" disabled={busy} onClick={p.onClose}>
          {done ? tr("Fermer") : tr("Annuler")}
        </button>
        {!done && (
          <button
            className="btn accent"
            disabled={busy || dup || !chosen.length}
            onClick={() => {
              setBusy(true);
              void p
                .onImport(
                  chosen.map(({ file, track }) => ({ file, track })),
                  (k, r) => setRows((x) => ({ ...x, [chosen[k]!.i]: r })),
                )
                .finally(() => setBusy(false));
            }}
          >
            {busy ? tr("Import en cours…") : tr("Importer {n} voix", { n: chosen.length })}
          </button>
        )}
      </div>
    </Modal>
  );
}

/**
 * The song frame of Logic's bar 1 in a PopRecord Logic project: one bar of lead-in when the first
 * downbeat is not at frame 0 (as logic/build_logicx.py `build_timeline`). Files exported from Logic
 * start there.
 */
export function logicStartFrame(meta: Meta, rate: number): number {
  const bpb = Math.max(1, meta.beatsPerBar || 4);
  if (meta.beats && meta.beats.length >= 2) {
    let beats = [...new Set(meta.beats.map((b) => Math.round(b.frame)))].sort((a, b) => a - b);
    const d0 = meta.beats.find((b) => b.acc)?.frame ?? beats[0]!;
    beats = beats.filter((f) => f >= d0).length >= 2 ? beats.filter((f) => f >= d0) : beats;
    const down = beats[0]!;
    const first = beats[1]! - beats[0]!;
    const lead = down > 0 ? Math.ceil(down / (bpb * first)) : 0;
    return Math.round(down - lead * bpb * first);
  }
  const beat = (60 * rate) / (meta.bpm || 120);
  const bar = beat * bpb;
  const bf = meta.beatFrame || 0;
  let down = bf - Math.floor(bf / bar) * bar;
  if (down >= bar - 0.5) down = 0;
  return Math.round(down > 0.5 ? down - bar : 0);
}

/**
 * Each track's name in a PopRecord Logic project ("Soprano - Alice"), as the server writes it:
 * the validated voices in creation order, look-alikes numbered "(2)", "(3)".
 */
export function logicNames(
  tracks: Track[],
  pisteName: (id: string) => string,
): (t: Track) => string {
  const base = (t: Track) =>
    `${pisteName(t.piste)}${t.label ? ` (${t.label})` : ""} - ${t.singer.name}`;
  const names = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const t of [...tracks]
    .filter((x) => x.versions.length)
    .sort((a, b) => a.createdAt - b.createdAt)) {
    const n = base(t);
    const k = seen.get(n) ?? 0;
    seen.set(n, k + 1);
    names.set(t.id, k ? `${n} (${k + 1})` : n);
  }
  return (t) => names.get(t.id) ?? base(t);
}
