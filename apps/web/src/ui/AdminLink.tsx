import { useEffect, useRef, useState } from "react";
import { api } from "../api";

import { tr } from "../i18n";
/** Whether the server can send admin links by e-mail (asked once per page load). */
let options: Promise<boolean> | null = null;
export function useMagicLink(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    options ??= api.authOptions().then(
      (r) => r.magicLink,
      () => false,
    );
    void options.then(setOn);
  }, []);
  return on;
}

/**
 * "Send me an admin link": one click for an admin name (the server knows its address), else an
 * address to type (only admins' addresses get a link; the answer is the same for any address).
 */
export function AdminLinkAsk({ singerId, compact }: { singerId?: string; compact?: boolean }) {
  const [email, setEmail] = useState("");
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const send = async () => {
    setBusy(true);
    setErr("");
    setMsg("");
    try {
      const r = await api.adminLink(singerId ? { singerId } : { email });
      setMsg(
        r.sentTo
          ? tr(
              "Lien envoyé à {sentTo}. Ouvre-le sur cet appareil (valable 15 minutes, une seule fois).",
              { sentTo: r.sentTo },
            )
          : tr(
              "Si cette adresse est celle d'un admin, un lien vient de partir. Ouvre-le sur cet appareil (valable 15 minutes, une seule fois).",
            ),
      );
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={`admin-link ${compact ? "compact" : ""}`}>
      {!singerId && (
        <label>
          {tr("Ton adresse e-mail admin")}
          <input
            type="email"
            autoComplete="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
      )}
      <button
        type="button"
        className="btn"
        disabled={busy || (!singerId && !email.includes("@"))}
        onClick={() => void send()}
      >
        {busy ? tr("Envoi…") : tr("📧 Recevoir un lien admin par e-mail")}
      </button>
      {msg && <div className="muted small">{msg}</div>}
      {err && <div className="error-text">{err}</div>}
    </div>
  );
}

/** #/admin-link/<token>: the link from the e-mail makes this browser's session admin. */
export function AdminLinkRedeem({ token, onDone }: { token: string; onDone: () => void }) {
  const [err, setErr] = useState("");
  const once = useRef(false);
  useEffect(() => {
    if (once.current) return;
    once.current = true;
    api.redeemAdminLink(token).then(
      () => {
        location.replace("#/"); // the token leaves the address bar and the history
        onDone();
      },
      (x: Error) => setErr(x.message),
    );
  }, [token, onDone]);
  return (
    <div className="screen center">
      <div className="brand big">PopRecord</div>
      {err ? (
        <div className="card form">
          <div className="error-text">{err}</div>
          <a className="btn" href="#/">
            {tr("Continuer")}
          </a>
        </div>
      ) : (
        <p className="muted">{tr("Ouverture de l'accès admin…")}</p>
      )}
    </div>
  );
}
