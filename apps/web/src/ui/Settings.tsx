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
      if (e.micRecovered) toast(`🎙 Micro retrouvé : ${e.micLabel}`);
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
      setErr(`Micro indisponible : ${(x as Error).message || (x as Error).name}`);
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
      <h1>Micro et casque</h1>
      <div className="card">
        <h2>Conseils</h2>
        <ul className="tips">
          <li>
            Un casque <b>filaire</b> (pas Bluetooth : il ajoute un retard qui varie).
          </li>
          <li>Un endroit calme, pas trop réverbérant ; le micro à une main de la bouche.</li>
          <li>Le son du casque ne doit pas repasser dans le micro : volume raisonnable.</li>
        </ul>
      </div>
      <div className="card">
        <h2>
          Micro <TutoLink ep={3} />
        </h2>
        {!engine ? (
          <button className="btn accent" onClick={() => void open()}>
            Activer le micro
          </button>
        ) : (
          <>
            <label>
              Entrée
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
                <option value="">Par défaut</option>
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
                  ? `Ton micro « ${prefs.micLabel} » n'est pas détecté : j'utilise le micro par défaut.`
                  : "Le micro choisi n'est pas détecté : j'utilise le micro par défaut."}{" "}
                <button
                  className="btn small"
                  onClick={() => {
                    update({ micId: "", micLabel: "" });
                    setMissing(false);
                  }}
                >
                  Oublier ce micro
                </button>
              </div>
            )}
            <div className="meter" title={`${db.toFixed(0)} dBFS`}>
              <div
                style={{ width: `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%` }}
                className={db > -3 ? "hot" : ""}
              />
            </div>
            <p className="muted small">
              Chante fort : la barre ne doit pas devenir rouge (baisse le gain de ton micro sinon).
            </p>
          </>
        )}
        {err && <div className="error-text">{err}</div>}
      </div>
      {engine && (
        <div className="card">
          <h2>
            Retard (latence) <TutoLink ep={4} />
          </h2>
          <p className="muted small">
            Le temps entre la musique dans ton casque et ta voix dans l'ordi. On le retire de chaque
            prise pour qu'elle tombe pile sur la musique. Mesure-le une fois par micro/casque : pose
            un écouteur contre le micro (ou enlève le casque, haut-parleurs à volume moyen), puis «
            Mesurer ».
          </p>
          <div className="row">
            <button
              className="btn accent"
              disabled={!!busy}
              onClick={async () => {
                setErr("");
                try {
                  setBusy("Mesure…");
                  const p = await measureLatency(engine, (f) =>
                    setBusy(`Mesure… ${Math.round(f * 100)} %`),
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
              {busy || "Mesurer"}
            </button>
            {profile && (
              <button
                className="btn ghost small"
                onClick={() => {
                  forgetLatency(engine.micLabel);
                  setProfile(null);
                }}
              >
                Oublier
              </button>
            )}
          </div>
          <p>
            {profile ? (
              <>
                Mesuré : <b>{profile.ms.toFixed(1)} ms</b> ({profile.accepted}/{profile.total}{" "}
                clics, écart {profile.spreadMs.toFixed(1)} ms)
                {profile.spreadMs > 5 && (
                  <span className="warn"> — mesure instable, recommence</span>
                )}
              </>
            ) : (
              <>
                Pas encore mesuré. Estimation du navigateur : <b>{estimate?.toFixed(0)} ms</b>{" "}
                (souvent fausse)
              </>
            )}
          </p>
          <label>
            Correction à l'oreille (ms, + si ta voix arrive en retard)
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
        <h2>Enregistrement</h2>
        <label>
          Musique avant le point d'enregistrement (s)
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
          Décompte : une mesure de clics (au tempo de l'endroit) avant d'enregistrer
        </label>
      </div>
    </div>
  );
}
