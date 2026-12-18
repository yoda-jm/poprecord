/** Listening effects controls: one lane's strip, and the master. */
import type { LaneFx, MasterFx } from "../audio/fx";

import { tr } from "../i18n";
function Knob({
  label,
  value,
  min,
  max,
  step,
  unit,
  onChange,
  reset,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  step: number;
  unit: string;
  onChange: (v: number) => void;
  reset: number;
}) {
  const shown =
    unit === "%"
      ? `${Math.round(value * 100)} %`
      : `${value > 0 && unit === "dB" ? "+" : ""}${value}${unit ? " " + unit : ""}`;
  return (
    <label className="knob" title={tr("Double-clic : valeur par défaut")}>
      <span>{label}</span>
      <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={value}
        onChange={(e) => onChange(Number(e.target.value))}
        onDoubleClick={() => onChange(reset)}
      />
      <b>{shown}</b>
    </label>
  );
}

const MID_FREQS = [250, 350, 500, 800, 1200, 2000, 3000, 5000];

export function LaneFxPanel({
  fx,
  preset,
  trimDb,
  onChange,
}: {
  fx: LaneFx;
  preset: LaneFx;
  trimDb: number | null;
  onChange: (f: LaneFx) => void;
}) {
  const set = (p: Partial<LaneFx>) => onChange({ ...fx, ...p });
  return (
    <div className={`fx-panel ${fx.on ? "" : "off"}`}>
      <label className="check">
        <input type="checkbox" checked={fx.on} onChange={(e) => set({ on: e.target.checked })} />{" "}
        {tr("Effets")}
      </label>
      <Knob
        label={tr("Coupe-bas")}
        value={fx.hp}
        min={20}
        max={400}
        step={5}
        unit="Hz"
        onChange={(v) => set({ hp: v })}
        reset={preset.hp}
      />
      <Knob
        label={tr("Graves")}
        value={fx.low}
        min={-12}
        max={12}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ low: v })}
        reset={0}
      />
      <label className="knob">
        <span>
          {tr("Médiums à")}{" "}
          <select value={fx.midF} onChange={(e) => set({ midF: Number(e.target.value) })}>
            {MID_FREQS.map((f) => (
              <option key={f} value={f}>
                {f >= 1000 ? `${f / 1000} k` : f}
              </option>
            ))}
          </select>
        </span>
        <input
          type="range"
          min={-12}
          max={12}
          step={0.5}
          value={fx.mid}
          onChange={(e) => set({ mid: Number(e.target.value) })}
          onDoubleClick={() => set({ mid: 0 })}
        />
        <b>
          {fx.mid > 0 ? "+" : ""}
          {fx.mid} {tr("dB")}
        </b>
      </label>
      <Knob
        label={tr("Aigus")}
        value={fx.high}
        min={-12}
        max={12}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ high: v })}
        reset={0}
      />
      <Knob
        label={tr("Compression")}
        value={fx.comp}
        min={0}
        max={1}
        step={0.05}
        unit="%"
        onChange={(v) => set({ comp: v })}
        reset={preset.comp}
      />
      <Knob
        label={tr("Réverbe")}
        value={fx.rev}
        min={-40}
        max={0}
        step={1}
        unit="dB"
        onChange={(v) => set({ rev: v })}
        reset={preset.rev}
      />
      <button className="btn small" onClick={() => onChange({ ...preset })}>
        {tr("Réglages d'origine")}
      </button>
      {trimDb !== null && Math.abs(trimDb) >= 0.5 && (
        <span
          className="muted small"
          title={tr(
            "Chaque voix est ramenée au même niveau d'écoute ; le fichier enregistré n'est pas modifié",
          )}
        >
          {tr("niveau auto")} {trimDb > 0 ? "+" : ""}
          {trimDb.toFixed(0)} {tr("dB")}
        </span>
      )}
    </div>
  );
}

export function MasterPanel({
  m,
  preset,
  onChange,
}: {
  m: MasterFx;
  preset: MasterFx;
  onChange: (m: MasterFx) => void;
}) {
  const set = (p: Partial<MasterFx>) => onChange({ ...m, ...p });
  return (
    <div className="fx-panel master">
      <Knob
        label={tr("Graves")}
        value={m.low}
        min={-12}
        max={12}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ low: v })}
        reset={0}
      />
      <Knob
        label={tr("Médiums")}
        value={m.mid}
        min={-12}
        max={12}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ mid: v })}
        reset={0}
      />
      <Knob
        label={tr("Aigus")}
        value={m.high}
        min={-12}
        max={12}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ high: v })}
        reset={0}
      />
      <Knob
        label={tr("Compression")}
        value={m.glue}
        min={0}
        max={1}
        step={0.05}
        unit="%"
        onChange={(v) => set({ glue: v })}
        reset={preset.glue}
      />
      <label className="check" title={tr("Empêche la saturation quand beaucoup de pistes jouent")}>
        <input
          type="checkbox"
          checked={m.limiter}
          onChange={(e) => set({ limiter: e.target.checked })}
        />{" "}
        {tr("Limiteur")}
      </label>
      <Knob
        label={tr("Réverbe")}
        value={m.rev}
        min={-30}
        max={6}
        step={1}
        unit="dB"
        onChange={(v) => set({ rev: v })}
        reset={preset.rev}
      />
      <Knob
        label={tr("Volume")}
        value={m.out}
        min={-24}
        max={6}
        step={0.5}
        unit="dB"
        onChange={(v) => set({ out: v })}
        reset={0}
      />
      <button className="btn small" onClick={() => onChange({ ...preset })}>
        {tr("Réglages d'origine")}
      </button>
    </div>
  );
}
