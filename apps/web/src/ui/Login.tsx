import { PasswordInput } from "./PasswordInput";
import { useEffect, useState } from "react";
import { api, type Me, type Singer } from "../api";

export function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="screen center">
      <div className="brand big">PopRecord</div>
      <p className="muted">On s'enregistre chacun chez soi, on chante tous ensemble.</p>
      <form
        className="card form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          try {
            await api.login(pw);
            onDone();
          } catch (x) {
            setErr((x as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        <label>
          Mot de passe du groupe
          <PasswordInput
            autoComplete="current-password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            autoFocus
          />
        </label>
        {err && <div className="error-text">{err}</div>}
        <button className="btn accent" disabled={busy || !pw}>
          Entrer
        </button>
      </form>
    </div>
  );
}

export function NamePicker({ me, onDone }: { me: Me; onDone: () => void }) {
  const [singers, setSingers] = useState<Singer[] | null>(null);
  const [id, setId] = useState("");
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    api.singers().then(
      (r) => setSingers(r.singers),
      (e: Error) => setErr(e.message),
    );
  }, []);
  const chosen = singers?.find((s) => s.id === id);
  const needPw = !!chosen?.admin && !me.admin;
  return (
    <div className="screen center">
      <h1>Qui es-tu ?</h1>
      <form
        className="card form"
        onSubmit={async (e) => {
          e.preventDefault();
          try {
            await api.pickSinger(needPw && pw ? { id, password: pw } : { id });
            onDone();
          } catch (x) {
            setErr((x as Error).message);
          }
        }}
      >
        <label>
          Ton nom
          <span className="row nowrap">
            <span className="swatch" style={{ background: chosen?.color ?? "transparent" }} />
            <select value={id} onChange={(e) => setId(e.target.value)} autoFocus>
              <option value="">Choisis…</option>
              {(singers ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </span>
        </label>
        {needPw && (
          <label>
            Mot de passe admin (facultatif)
            <PasswordInput
              autoComplete="current-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
            />
            <span className="muted small">
              Avec, {chosen!.name} voit les prises de tout le monde (une seule fois par appareil).
              Sans, tu entres comme les autres ; tu pourras l'entrer plus tard dans Admin.
            </span>
          </label>
        )}
        {err && <div className="error-text">{err}</div>}
        <button className="btn accent" disabled={!id}>
          C'est moi
        </button>
        <p className="muted small">Pas dans la liste ? Demande à l'admin de t'ajouter.</p>
      </form>
      {me.admin && (
        <a className="btn ghost" href="#/admin">
          Admin
        </a>
      )}
    </div>
  );
}
