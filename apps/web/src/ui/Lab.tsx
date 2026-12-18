import { useEffect, useState } from "react";
import { api, labUrl, upload, type LabFile } from "../api";
import { zipFiles } from "./zip";

import { locale, tr } from "../i18n";
const size = (n: number) =>
  n >= 1024 * 1024
    ? `${(n / 1024 / 1024).toFixed(1)} Mo`
    : `${Math.max(1, Math.round(n / 1024))} ko`;
const when = (t: number) =>
  new Date(t).toLocaleString(locale, { dateStyle: "short", timeStyle: "short" });
const lines = (s?: string) => (s ?? "").split("\n").filter((l) => l.trim());

/** Logic Pro lab (admin): small tests run by hand in Logic, like unit tests, with their verdicts. */
export function Lab() {
  const [files, setFiles] = useState<LabFile[]>([]);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const load = async () => {
    try {
      setFiles((await api.labFiles()).files);
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const tests = files
    .filter((f) => f.kind === "test")
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0) || a.createdAt - b.createdAt);
  const uploads = files.filter((f) => f.kind === "upload");
  const last = (t: LabFile) => uploads.find((u) => u.test === t.id && u.result);
  const groups: [string, LabFile[]][] = [];
  for (const t of tests) {
    const g = t.group || "Tests";
    const e = groups.find(([n]) => n === g);
    if (e) e[1].push(t);
    else groups.push([g, [t]]);
  }
  const ok = tests.filter((t) => last(t)?.result === "ok").length;
  const ko = tests.filter((t) => last(t)?.result === "ko").length;
  return (
    <div className="screen">
      <h1>{tr("Labo Logic Pro")}</h1>
      <p className="hint">
        {tr(
          "Chaque test vérifie UNE chose dans un projet minuscule. Télécharge-le, ouvre-le dans Logic, regarde le point indiqué, puis clique ✓ ou ✗ (un mot de commentaire aide). Les tests « À fabriquer » sont l'inverse : tu fais une seule action dans Logic et tu m'envoies le projet.",
        )}
      </p>
      <p>
        <strong>{tests.length}</strong> {tr("tests ·")} <span className="lab-ok">✓ {ok}</span> ·{" "}
        <span className="lab-ko">✗ {ko}</span> · {tests.length - ok - ko} {tr("à faire")}
      </p>
      {err && <div className="error-text">{err}</div>}
      {groups.map(([g, list]) => (
        <section key={g}>
          <h2>{g}</h2>
          <div className="lab-list">
            {list.map((t) => (
              <TestRow
                key={t.id}
                t={t}
                verdict={last(t)}
                open={open === t.id}
                onToggle={() => setOpen(open === t.id ? null : t.id)}
                onDone={load}
              />
            ))}
          </div>
        </section>
      ))}

      <h2>{tr("Historique des résultats")}</h2>
      {!uploads.length && <p className="muted">{tr("Rien pour l'instant.")}</p>}
      <div className="lab-list">
        {uploads.map((f) => (
          <div className="card lab-row" key={f.id}>
            <div className="row">
              <span className={f.result === "ok" ? "lab-ok" : f.result === "ko" ? "lab-ko" : ""}>
                {f.result === "ok" ? "✓" : f.result === "ko" ? "✗" : "•"}
              </span>
              <strong>{tests.find((t) => t.id === f.test)?.code || f.code || "—"}</strong>
              <span className="muted small">{when(f.createdAt)}</span>
              {f.size > 0 && (
                <a href={labUrl(`/api/debug/logicx/${f.id}`)} download={f.name}>
                  {f.name} ({size(f.size)})
                </a>
              )}
              <button
                className="btn small"
                onClick={async () => {
                  if (!confirm(tr("Supprimer ce résultat ?"))) return;
                  await api.labDelete(f.id);
                  await load();
                }}
              >
                ×
              </button>
            </div>
            {f.note && <div style={{ whiteSpace: "pre-wrap" }}>{f.note}</div>}
            {/\.(jpe?g|png|heic|gif|webp)$/i.test(f.name) && f.size > 0 && (
              <a href={labUrl(`/api/debug/logicx/${f.id}`)} target="_blank" rel="noreferrer">
                <img
                  src={labUrl(`/api/debug/logicx/${f.id}`)}
                  alt={f.name}
                  style={{ maxWidth: 240 }}
                />
              </a>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function TestRow(props: {
  t: LabFile;
  verdict?: LabFile;
  open: boolean;
  onToggle: () => void;
  onDone: () => Promise<void>;
}) {
  const { t, verdict, open } = props;
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async (result: "" | "ok" | "ko") => {
    setErr("");
    if (!result && !files.length && !note.trim()) return;
    setBusy(true);
    try {
      const list: (File | null)[] = files.length ? files : [null];
      for (const [i, file] of list.entries()) {
        const q = new URLSearchParams({
          name: file?.name ?? `${t.code || "test"} - ${result || "note"}.txt`,
          note: i === 0 ? note : `(${i + 1}/${list.length})`,
          test: t.id,
          code: t.code ?? "",
          result,
        });
        if (!file) q.set("nofile", "1");
        await upload(labUrl(`/api/debug/logicx/uploads?${q}`), file ?? new Blob([]));
      }
      setNote("");
      setFiles([]);
      await props.onDone();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const make = !t.size; // a reference to make in Logic: nothing to download
  const cls = verdict?.result === "ok" ? "lab-ok" : verdict?.result === "ko" ? "lab-ko" : "muted";
  return (
    <div className="card lab-row">
      <div className="row" style={{ cursor: "pointer" }} onClick={props.onToggle}>
        <span className={cls} title={verdict ? when(verdict.createdAt) : tr("pas encore fait")}>
          {verdict?.result === "ok" ? "✓" : verdict?.result === "ko" ? "✗" : "○"}
        </span>
        <code>{t.code}</code>
        <strong>{t.title}</strong>
        <span className="muted small">{open ? "▴" : "▾"}</span>
      </div>
      {open && (
        <div className="lab-body">
          {t.goal && <p style={{ whiteSpace: "pre-wrap" }}>{t.goal}</p>}
          {lines(t.steps).length > 0 && (
            <>
              <h3>{make ? tr("À faire dans Logic") : tr("Quoi faire")}</h3>
              <ol>
                {lines(t.steps).map((l, i) => (
                  <li key={i}>{l.replace(/^\s*\d+[.)]\s*/, "")}</li>
                ))}
              </ol>
            </>
          )}
          {lines(t.expected).length > 0 && (
            <>
              <h3>{make ? tr("À m'envoyer") : tr("✓ si")}</h3>
              <ul>
                {lines(t.expected).map((l, i) => (
                  <li key={i}>{l}</li>
                ))}
              </ul>
            </>
          )}
          {t.note && (
            <p className="muted small" style={{ whiteSpace: "pre-wrap" }}>
              {t.note}
            </p>
          )}
          {t.size > 0 && (
            <div className="row">
              <a
                className="btn accent"
                href={labUrl(`/api/debug/logicx/${t.id}`)}
                download={t.name}
              >
                ⤓ {t.name} ({size(t.size)})
              </a>
            </div>
          )}
          <label>
            {tr("Commentaire (ce que tu as vu)")}
            <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          </label>
          <label>
            {make
              ? tr("Fichier fabriqué ou photos de l'écran")
              : tr("Photos ou fichiers (plusieurs possibles), facultatif")}
            <input
              type="file"
              multiple
              accept="image/*,.zip,.logicx,.aif,.aiff,.wav,*/*"
              onChange={(e) => setFiles((x) => [...x, ...Array.from(e.target.files ?? [])])}
            />
          </label>
          <label>
            {tr("Ou un projet .logicx tel quel (sans l'audio, zippé pour toi)")}
            <input
              type="file"
              // @ts-expect-error non-standard but supported by Safari, Chrome and Firefox
              webkitdirectory=""
              onChange={async (e) => {
                const all = Array.from(e.target.files ?? []);
                if (!all.length) return;
                const keep = all.filter(
                  (f) =>
                    !/(^|\/)(Media|Undo Data\.nosync)\//.test(f.webkitRelativePath) &&
                    !f.name.endsWith(".DS_Store"),
                );
                const root = all[0]!.webkitRelativePath.split("/")[0] || "projet.logicx";
                const zip = await zipFiles(
                  keep.map((f) => ({ path: f.webkitRelativePath, file: f })),
                );
                setFiles((x) => [
                  ...x,
                  new File([zip], `${root}.zip`, { type: "application/zip" }),
                ]);
              }}
            />
          </label>
          {files.length > 0 && (
            <div className="muted small">
              {tr("À envoyer :")} {files.map((f) => `${f.name} (${size(f.size)})`).join(", ")}
            </div>
          )}
          {err && <div className="error-text">{err}</div>}
          <div className="row">
            {make ? (
              <button
                className="btn accent"
                disabled={(!files.length && !note.trim()) || busy}
                onClick={() => void send("ok")}
              >
                {busy ? tr("Envoi…") : tr("Envoyer")}
              </button>
            ) : (
              <>
                <button className="btn lab-okbtn" disabled={busy} onClick={() => void send("ok")}>
                  {tr("✓ Conforme")}
                </button>
                <button className="btn lab-kobtn" disabled={busy} onClick={() => void send("ko")}>
                  {tr("✗ Pas conforme")}
                </button>
                <button
                  className="btn"
                  disabled={busy || (!files.length && !note.trim())}
                  onClick={() => void send("")}
                >
                  {tr("Envoyer sans verdict")}
                </button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
