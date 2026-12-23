import { useCallback, useEffect, useState } from "react";
import { api, ApiError, type Me } from "../api";
import { Login, NamePicker } from "./Login";
import { Projects } from "./Projects";
import { Studio } from "./Studio";
import { Settings } from "./Settings";
import { Admin } from "./Admin";
import { SongEditor } from "./SongEditor";
import { Lab } from "./Lab";
import { AdminLinkRedeem } from "./AdminLink";
import { LogicSend } from "./LogicSend";
import { Tutos } from "./Tutos";
import { LangSwitch } from "./LangSwitch";

import { tr } from "../i18n";
function useHash(): string {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const f = () => setH(location.hash);
    window.addEventListener("hashchange", f);
    return () => window.removeEventListener("hashchange", f);
  }, []);
  return h;
}

export function App() {
  const [me, setMe] = useState<Me | null | "out">(null);
  const [error, setError] = useState("");
  const hash = useHash();
  const refresh = useCallback(async () => {
    try {
      setMe(await api.me());
      setError("");
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setMe("out");
      else setError((e as Error).message);
    }
  }, []);
  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (error)
    return (
      <div className="screen center">
        <div className="card error">{error}</div>
        <button className="btn" onClick={() => void refresh()}>
          {tr("Réessayer")}
        </button>
      </div>
    );
  const labPath =
    location.pathname.replace(/\/$/, "") === "/debug/logicx" || hash.startsWith("#/debug/logicx");
  if (labPath)
    return (
      <div className="app">
        <main>
          <Lab />
        </main>
      </div>
    );
  // /logic: send a Logic project back (public, sending only)
  if (location.pathname.replace(/\/$/, "").toLowerCase() === "/logic") return <LogicSend />;
  // /tutos: the tutorial videos, public like the Logic lab (no login)
  if (location.pathname.replace(/\/$/, "") === "/tutos" || hash.startsWith("#/tutos"))
    return <Tutos />;
  const link = /^#\/admin-link\/([A-Za-z0-9_-]+)/.exec(hash);
  if (link) return <AdminLinkRedeem token={link[1]!} onDone={() => void refresh()} />;
  if (me === null) return <div className="screen center">{tr("Chargement…")}</div>;
  if (me === "out") return <Login onDone={refresh} />;
  const lab =
    location.pathname.replace(/\/$/, "") === "/debug/logicx" || hash.startsWith("#/debug/logicx");
  if (!me.singer && !hash.startsWith("#/admin") && !lab)
    return <NamePicker me={me} onDone={refresh} />;

  const m = /^#\/p\/([A-Za-z0-9_-]+)/.exec(hash);
  let body;
  if (lab) body = me.admin ? <Lab /> : <Admin me={me} onChange={refresh} />;
  else if (m) body = <Studio key={m[1]} projectId={m[1]!} me={me} />;
  else if (hash.startsWith("#/reglages")) body = <Settings />;
  else if (hash.startsWith("#/admin/songs/") && me.admin) {
    const sid = hash.slice("#/admin/songs/".length);
    body = <SongEditor id={sid === "new" ? null : sid} />;
  } else if (hash.startsWith("#/admin")) body = <Admin me={me} onChange={refresh} />;
  else body = <Projects me={me} />;

  return (
    <div className="app">
      <header className="app-head">
        <a className="brand" href="#/">
          PopRecord
        </a>
        <nav>
          <LangSwitch />
          <a
            href="/tutos"
            target="_blank"
            rel="noopener"
            title={tr("Les tutos vidéo (nouvel onglet)")}
          >
            📺<span className="nav-label"> {tr("Tutos")}</span>
          </a>
          <a href="#/reglages" aria-current={hash.startsWith("#/reglages") ? "page" : undefined}>
            🎙<span className="nav-label"> {tr("🎙 Micro").replace(/^🎙\s*/, "")}</span>
          </a>
          {(me.admin || me.singer?.admin) && (
            <a href="#/admin" aria-current={hash.startsWith("#/admin") ? "page" : undefined}>
              {tr("⚙ Admin")}
            </a>
          )}
          <button
            className="who"
            title={tr("Changer de nom")}
            onClick={async () => {
              await api.forgetSinger();
              await refresh();
            }}
          >
            {me.singer ? me.singer.name : "?"} ▾
          </button>
        </nav>
      </header>
      <main>{body}</main>
    </div>
  );
}
