import { PasswordInput } from "./PasswordInput";
import { useEffect, useState } from "react";
import { api, type Me, type Singer } from "../api";
import { TutoLink } from "./TutoLink";
import { AdminLinkAsk, useMagicLink } from "./AdminLink";
import { LangSwitch } from "./LangSwitch";
import { tr } from "../i18n";

export function Login({ onDone }: { onDone: () => void }) {
  const [pw, setPw] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const magic = useMagicLink();
  return (
    <div className="screen center">
      <LangSwitch className="corner" />
      <div className="brand big">PopRecord</div>
      <p className="muted">{tr("On s'enregistre chacun chez soi, on chante tous ensemble.")}</p>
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
          {tr("Mot de passe du groupe")}
          <PasswordInput
            autoComplete="current-password"
            value={pw}
            onChange={(e) => setPw(e.target.value)}
            autoFocus
          />
        </label>
        {err && <div className="error-text">{err}</div>}
        <button className="btn accent" disabled={busy || !pw}>
          {tr("Entrer")}
        </button>
      </form>
      <TutoLink>{tr("Première fois ? Regarde les tutos vidéo")}</TutoLink>
      {magic && (
        <details className="card form">
          <summary className="muted">{tr("Admin ? Entrer avec un lien reçu par e-mail")}</summary>
          <AdminLinkAsk />
        </details>
      )}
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
  const magic = useMagicLink();
  return (
    <div className="screen center">
      <h1>{tr("Qui es-tu ?")}</h1>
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
          {tr("Ton nom")}
          <span className="row nowrap">
            <span className="swatch" style={{ background: chosen?.color ?? "transparent" }} />
            <select value={id} onChange={(e) => setId(e.target.value)} autoFocus>
              <option value="">{tr("Choisis…")}</option>
              {(singers ?? []).map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </span>
        </label>
        {needPw && magic && (
          <div className="admin-choice">
            <span className="muted small">
              {tr("Admin :")} {chosen!.name}{" "}
              {tr(
                "peut voir les prises de tout le monde sur cet appareil (une seule fois par appareil). Sans, tu entres comme les autres ; tu pourras le faire plus tard dans Admin.",
              )}
            </span>
            <AdminLinkAsk singerId={chosen!.id} />
            <details>
              <summary className="muted small">{tr("ou avec le mot de passe admin")}</summary>
              <PasswordInput
                autoComplete="current-password"
                value={pw}
                onChange={(e) => setPw(e.target.value)}
              />
            </details>
          </div>
        )}
        {needPw && !magic && (
          <label>
            {tr("Mot de passe admin (facultatif)")}
            <PasswordInput
              autoComplete="current-password"
              value={pw}
              onChange={(e) => setPw(e.target.value)}
            />
            <span className="muted small">
              {tr("Avec,")} {chosen!.name}{" "}
              {tr(
                "voit les prises de tout le monde (une seule fois par appareil). Sans, tu entres comme les autres ; tu pourras l'entrer plus tard dans Admin.",
              )}
            </span>
          </label>
        )}
        {err && <div className="error-text">{err}</div>}
        <button className="btn accent" disabled={!id}>
          {tr("C'est moi")}
        </button>
        <p className="muted small">{tr("Pas dans la liste ? Demande à l'admin de t'ajouter.")}</p>
      </form>
      {me.admin && (
        <a className="btn ghost" href="#/admin">
          {tr("Admin")}
        </a>
      )}
    </div>
  );
}
