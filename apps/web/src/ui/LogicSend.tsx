import { useState } from "react";
import { upload } from "../api";
import { tServer, tr } from "../i18n";
import { LangSwitch } from "./LangSwitch";

/**
 * /logic: a public page (short address, typed by hand, no key, no login) to send a Logic project
 * back. Sending only: nothing is listed or downloaded here. The file lands in the Logic lab.
 */
export function LogicSend() {
  const [who, setWho] = useState("");
  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [pct, setPct] = useState<number | null>(null);
  const [done, setDone] = useState("");
  const [err, setErr] = useState("");
  const send = async () => {
    if (!file) return;
    setErr("");
    setDone("");
    setPct(0);
    try {
      const q = new URLSearchParams({ name: file.name, who: who.trim(), note: note.trim() });
      await upload(`/api/logic-upload?${q}`, file, (f) => setPct(Math.round(f * 100)));
      setDone(file.name);
      setFile(null);
      setNote("");
    } catch (x) {
      setErr(tServer((x as Error).message));
    } finally {
      setPct(null);
    }
  };
  return (
    <div className="screen center">
      <div style={{ position: "absolute", top: 12, right: 12 }}>
        <LangSwitch />
      </div>
      <div className="card" style={{ maxWidth: 560, textAlign: "left" }}>
        <h2>{tr("Envoyer un projet Logic")}</h2>
        <ol>
          <li>{tr("Ferme Logic (le projet doit être enregistré).")}</li>
          <li>
            {tr(
              "Dans le Finder, clic droit sur le projet (le fichier .logicx) > Compresser : tu obtiens un .zip.",
            )}
          </li>
          <li>{tr("Choisis ce .zip ci-dessous, puis Envoyer (2 Go au plus).")}</li>
        </ol>
        <label>
          {tr("Ton prénom")}
          <input value={who} maxLength={60} onChange={(e) => setWho(e.target.value)} />
        </label>
        <label>
          {tr("Un mot pour l'admin (facultatif)")}
          <textarea
            value={note}
            maxLength={2000}
            rows={3}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <input
          key={done}
          type="file"
          accept=".zip,application/zip"
          disabled={pct !== null}
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
        />
        <div className="row">
          <button
            className="btn accent"
            disabled={!file || !who.trim() || pct !== null}
            onClick={() => void send()}
          >
            {pct !== null ? tr("Envoi… {pct} %", { pct }) : tr("Envoyer")}
          </button>
        </div>
        {pct !== null && <progress max={100} value={pct} style={{ width: "100%" }} />}
        {pct !== null && (
          <p className="muted small">
            {tr("Laisse cette page ouverte jusqu'à la fin de l'envoi.")}
          </p>
        )}
        {done && (
          <p className="ok">
            {tr("✓ {name} est bien arrivé. Merci ! Tu peux fermer cette page.", { name: done })}
          </p>
        )}
        {err && <p className="error">{err}</p>}
      </div>
    </div>
  );
}
