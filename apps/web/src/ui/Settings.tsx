import { useEffect, useRef, useState } from "react";
import { toast } from "./toast";
import { Engine } from "../audio/engine";
import {
  forgetLatency,
  loadAdjust,
  loadLatency,
  measureLatency,
  saveAdjust,
  saveLatency,
  type LatencyProfile,
} from "../audio/latency";
import { TutoLink } from "./TutoLink";
import { loadPrefs, savePrefs, type Prefs } from "./prefs";

import { tr } from "../i18n";
/** Microphone, latency measurement and recording preferences (this device). */
export function Settings() {
  const [prefs, setPrefs] = useState<Prefs>(loadPrefs);
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);
  const [missing, setMissing] = useState(false);
  const [engine, setEngine] = useState<Engine | null>(null);
  const [level, setLevel] = useState(0);
  const [profile, setProfile] = useState<LatencyProfile | null>(null);
  const [adjust, setAdjust] = useState(0);
  const [estimate, setEstimate] = useState<number | null>(null);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const raf = useRef(0);

  const update = (p: Partial<Prefs>) => {
    const n = { ...prefs, ...p };
    setPrefs(n);
    savePrefs(n);
  };

  const open = async (micId = prefs.micId) => {
    setErr("");
    try {
      const e = engine ?? new Engine(48000);
      await e.openMic(micId || undefined, micId === prefs.micId ? prefs.micLabel : undefined);
      setMissing(e.micFellBack);
      if (e.micRecovered) toast(tr("🎙 Micro retrouvé : {micLabel}", { micLabel: e.micLabel }));
      if (e.micRecovered || (micId && !e.micFellBack))
        update({ micId: e.micRecovered ? e.micDeviceId : micId, micLabel: e.micLabel });
      setEngine(e);
      setDevices(
        (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput"),
      );
      setProfile(loadLatency(e.micLabel));
      setAdjust(loadAdjust(e.micLabel));
      setEstimate(e.estimatedRoundTripMs());
      cancelAnimationFrame(raf.current);
      const tick = () => {
        setLevel(e.level);
        raf.current = requestAnimationFrame(tick);
      };
      tick();
    } catch (x) {
      setErr(
        tr("Micro indisponible : {name}", { name: (x as Error).message || (x as Error).name }),
      );
    }
  };
  useEffect(
    () => () => {
      cancelAnimationFrame(raf.current);
      void engine?.close();
    },
    [engine],
  );

  const db = level > 0 ? 20 * Math.log10(level) : -90;
  return (
    <div className="screen narrow">
      <h1>{tr("Micro et casque")}</h1>
      <div className="card">
        <h2>{tr("Conseils")}</h2>
        <ul className="tips">
          <li>
            {tr("Un casque")} <b>{tr("filaire")}</b>{" "}
            {tr("(pas Bluetooth : il ajoute un retard qui varie).")}
          </li>
          <li>
            {tr("Un endroit calme, pas trop réverbérant ; le micro à une main de la bouche.")}
          </li>
          <li>{tr("Le son du casque ne doit pas repasser dans le micro : volume raisonnable.")}</li>
        </ul>
      </div>
      <div className="card">
        <h2>
          {tr("Micro")} <TutoLink ep={3} />
        </h2>
        {!engine ? (
          <button className="btn accent" onClick={() => void open()}>
            {tr("Activer le micro")}
          </button>
        ) : (
          <>
            <label>
              {tr("Entrée")}
              <select
                value={prefs.micId}
                onChange={(e) => {
                  update({
                    micId: e.target.value,
                    micLabel: devices.find((d) => d.deviceId === e.target.value)?.label ?? "",
                  });
                  void open(e.target.value);
                }}
              >
                <option value="">{tr("Par défaut")}</option>
                {devices.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || d.deviceId.slice(0, 8)}
                  </option>
                ))}
              </select>
            </label>
            {missing && prefs.micId && (
              <div className="warn">
                {prefs.micLabel
                  ? tr(
                      "Ton micro « {micLabel} » n'est pas détecté : j'utilise le micro par défaut.",
                      { micLabel: prefs.micLabel },
                    )
                  : tr("Le micro choisi n'est pas détecté : j'utilise le micro par défaut.")}{" "}
                <button
                  className="btn small"
                  onClick={() => {
                    update({ micId: "", micLabel: "" });
                    setMissing(false);
                  }}
                >
                  {tr("Oublier ce micro")}
                </button>
              </div>
            )}
            <div className="meter" title={tr("{v1} dBFS", { v1: db.toFixed(0) })}>
              <div
                style={{ width: `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%` }}
                className={db > -3 ? "hot" : ""}
              />
            </div>
            <p className="muted small">
              {tr(
                "Chante fort : la barre ne doit pas devenir rouge (baisse le gain de ton micro sinon).",
              )}
            </p>
          </>
        )}
        {err && <div className="error-text">{err}</div>}
      </div>
      {engine && (
        <div className="card">
          <h2>
            {tr("Retard (latence)")} <TutoLink ep={4} />
          </h2>
          <p className="muted small">
            {tr(
              "Le temps entre la musique dans ton casque et ta voix dans l'ordi. On le retire de chaque prise pour qu'elle tombe pile sur la musique. Mesure-le une fois par micro/casque : pose un écouteur contre le micro (ou enlève le casque, haut-parleurs à volume moyen), puis « Mesurer ».",
            )}
          </p>
          <div className="row">
            <button
              className="btn accent"
              disabled={!!busy}
              onClick={async () => {
                setErr("");
                try {
                  setBusy(tr("Mesure…"));
                  const p = await measureLatency(engine, (f) =>
                    setBusy(tr("Mesure… {v1} %", { v1: Math.round(f * 100) })),
                  );
                  saveLatency(p);
                  setProfile(p);
                } catch (x) {
                  setErr((x as Error).message);
                } finally {
                  setBusy("");
                }
              }}
            >
              {busy || tr("Mesurer")}
            </button>
            {profile && (
              <button
                className="btn ghost small"
                onClick={() => {
                  forgetLatency(engine.micLabel);
                  setProfile(null);
                }}
              >
                {tr("Oublier")}
              </button>
            )}
          </div>
          <p>
            {profile ? (
              <>
                {tr("Mesuré :")}{" "}
                <b>
                  {profile.ms.toFixed(1)} {tr("ms")}
                </b>{" "}
                ({profile.accepted}/{profile.total} {tr("clics, écart")}{" "}
                {profile.spreadMs.toFixed(1)} {tr("ms)")}
                {profile.spreadMs > 5 && (
                  <span className="warn"> {tr("— mesure instable, recommence")}</span>
                )}
              </>
            ) : (
              <>
                {tr("Pas encore mesuré. Estimation du navigateur :")}{" "}
                <b>
                  {estimate?.toFixed(0)} {tr("ms")}
                </b>{" "}
                {tr("(souvent fausse)")}
              </>
            )}
          </p>
          <label>
            {tr("Correction à l'oreille (ms, + si ta voix arrive en retard)")}
            <input
              type="number"
              step={1}
              value={adjust}
              onChange={(e) => {
                const v = Number(e.target.value) || 0;
                setAdjust(v);
                saveAdjust(engine.micLabel, v);
              }}
            />
          </label>
        </div>
      )}
      <div className="card">
        <h2>{tr("Enregistrement")}</h2>
        <label>
          {tr("Musique avant le point d'enregistrement (s)")}
          <input
            type="number"
            min={0}
            max={10}
            step={0.5}
            value={prefs.prerollS}
            onChange={(e) => update({ prerollS: Math.max(0, Number(e.target.value) || 0) })}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={prefs.countIn}
            onChange={(e) => update({ countIn: e.target.checked })}
          />{" "}
          {tr("Décompte : une mesure de clics (au tempo de l'endroit) avant d'enregistrer")}
        </label>
      </div>
    </div>
  );
}
