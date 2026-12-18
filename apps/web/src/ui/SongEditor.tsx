/**
 * Admin: create and edit a song without the command-line tools: title, duration, guides (any
 * audio file the browser can decode, converted to WAV at the song's rate before upload), voices
 * with their guide and starting note, markers, tempo for the count-in, archive.
 *
 *   #/admin/songs/new        new song (title + guides)
 *   #/admin/songs/<id>       edit
 */
import { useEffect, useMemo, useState } from "react";
import { api, upload, type Meta, type Piste, type ProjectFull, type Ref } from "../api";
import { decodeAudioFile, encodeWav24Stereo } from "../audio/wav";
import { tr } from "../i18n";

const RATE = 48000;
export const REF_KINDS = ["record", "voices", "notes", "click", "guide"] as const;
const kindLabel = (k: string) =>
  ({
    record: tr("Enregistrement"),
    voices: tr("Voix isolées"),
    notes: tr("Notes (piano)"),
    click: tr("Clic"),
    guide: tr("Autre guide"),
  })[k] ?? k;

/** a likely kind from a file name */
function guessKind(name: string): string {
  const n = name.toLowerCase();
  if (/click|clic|metronom/.test(n)) return "click";
  if (/piano|notes?\b|midi/.test(n)) return "notes";
  if (/voice|voix|vocal|stem|acapella|a cappella/.test(n)) return "voices";
  if (/record|master|mix|original|full|complet/.test(n)) return "record";
  return "guide";
}

/** "1:23.5", "83.5", "83,5" -> seconds; NaN if unreadable */
export function parseTime(s: string): number {
  const x = s.trim().replace(",", ".");
  if (!x) return NaN;
  const parts = x.split(":").map(Number);
  if (parts.some((p) => !Number.isFinite(p) || p < 0)) return NaN;
  return parts.reduce((a, p) => a * 60 + p, 0);
}
export function fmtTime(sec: number): string {
  const m = Math.floor(sec / 60);
  const s = sec - m * 60;
  return `${m}:${s < 10 ? "0" : ""}${s.toFixed(2).replace(/\.?0+$/, "")}`;
}

const NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];
/** "C4", "F#3", "Bb4" (also do/ré/mi…) -> MIDI; NaN if unreadable */
export function parseNote(s: string): number {
  const fr: Record<string, string> = {
    do: "C",
    re: "D",
    ré: "D",
    mi: "E",
    fa: "F",
    sol: "G",
    la: "A",
    si: "B",
  };
  const m = /^\s*([A-Ga-g]|do|ré|re|mi|fa|sol|la|si)\s*(#|♯|b|♭)?\s*(-?\d)\s*$/i.exec(s);
  if (!m) return NaN;
  const letter = (fr[m[1]!.toLowerCase()] ?? m[1]!).toUpperCase();
  const pc = NOTES.indexOf(letter) + (m[2] === "#" || m[2] === "♯" ? 1 : m[2] ? -1 : 0);
  return (Number(m[3]) + 1) * 12 + pc;
}
export const noteName = (midi: number) => `${NOTES[midi % 12]}${Math.floor(midi / 12) - 1}`;

/** decode any audio file at `rate`, as a 24-bit WAV (mono or stereo) */
async function toWav(file: File, rate: number): Promise<{ wav: Blob; frames: number }> {
  const ctx = new OfflineAudioContext(1, 1, rate);
  let b = await decodeAudioFile(ctx, file);
  if (b.numberOfChannels > 2) {
    const st = new AudioBuffer({ numberOfChannels: 2, length: b.length, sampleRate: rate });
    for (let c = 0; c < 2; c++) {
      const out = st.getChannelData(c);
      for (let k = c; k < b.numberOfChannels; k += 2) {
        const d = b.getChannelData(k);
        for (let i = 0; i < d.length; i++) out[i]! += d[i]! / Math.ceil(b.numberOfChannels / 2);
      }
    }
    b = st;
  }
  return { wav: encodeWav24Stereo(b), frames: b.length };
}

interface Pending {
  file: File;
  name: string;
  kind: string;
}

/** files picked for upload, with their name and kind */
function FilePicker({
  files,
  onChange,
  disabled,
}: {
  files: Pending[];
  onChange: (f: Pending[]) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <input
        type="file"
        accept="audio/*,.wav,.aif,.aiff,.mp3,.m4a,.flac,.ogg"
        multiple
        disabled={disabled}
        onChange={(e) => {
          const add = [...(e.target.files ?? [])].map((file) => ({
            file,
            name: file.name.replace(/\.[^.]+$/, "").slice(0, 60),
            kind: guessKind(file.name),
          }));
          onChange([...files, ...add]);
          e.target.value = "";
        }}
      />
      {files.length > 0 && (
        <ul className="plain song-files">
          {files.map((f, i) => (
            <li key={i} className="row">
              <input
                value={f.name}
                maxLength={60}
                aria-label={tr("Nom du guide")}
                onChange={(e) =>
                  onChange(files.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))
                }
              />
              <select
                value={f.kind}
                aria-label={tr("Type")}
                onChange={(e) =>
                  onChange(files.map((x, j) => (j === i ? { ...x, kind: e.target.value } : x)))
                }
              >
                {REF_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {kindLabel(k)}
                  </option>
                ))}
              </select>
              <span className="muted small">{(f.file.size / 1e6).toFixed(1)} MB</span>
              <button
                type="button"
                className="btn small ghost"
                title={tr("Retirer")}
                onClick={() => onChange(files.filter((_, j) => j !== i))}
              >
                ✕
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** convert and upload files as guides; returns the new refs */
async function sendGuides(
  pid: string,
  rate: number,
  files: Pending[],
  firstSort: number,
  status: (s: string) => void,
): Promise<{ refs: Ref[]; frames: number }> {
  const refs: Ref[] = [];
  let frames = 0;
  for (const [i, f] of files.entries()) {
    status(tr("Conversion de « {name} »…", { name: f.name }));
    const { wav, frames: n } = await toWav(f.file, rate);
    frames = Math.max(frames, n);
    const q = new URLSearchParams({
      name: f.name || f.file.name,
      kind: f.kind,
      sort: String(firstSort + i),
      ...(f.kind === "click" ? { muted: "1" } : {}),
    });
    const r = await upload<{ ref: Ref }>(`/api/projects/${pid}/refs?${q}`, wav, (p) =>
      status(tr("Envoi de « {name} » : {p} %", { name: f.name, p: Math.round(p * 100) })),
    );
    refs.push(r.ref);
  }
  return { refs, frames };
}

export function SongEditor({ id }: { id: string | null }) {
  return id ? <EditSong key={id} id={id} /> : <NewSong />;
}

function NewSong() {
  const [title, setTitle] = useState("");
  const [files, setFiles] = useState<Pending[]>([]);
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  return (
    <div className="screen narrow">
      <p>
        <a href="#/admin">← {tr("Admin")}</a>
      </p>
      <h1>{tr("Nouvelle chanson")}</h1>
      <form
        className="card form"
        onSubmit={async (e) => {
          e.preventDefault();
          setErr("");
          try {
            setBusy(tr("Lecture des fichiers…"));
            // the timeline lasts as long as the longest guide (can be changed afterwards)
            let frames = 0;
            for (const f of files) {
              const ctx = new OfflineAudioContext(1, 1, RATE);
              frames = Math.max(frames, (await decodeAudioFile(ctx, f.file)).length);
            }
            const { project } = await api.createProject({
              title: title.trim(),
              sampleRate: RATE,
              frames: Math.max(frames, RATE),
              meta: { pistes: [], markers: [] },
            });
            await sendGuides(project.id, RATE, files, 0, setBusy);
            location.hash = `#/admin/songs/${project.id}`;
          } catch (x) {
            setErr((x as Error).message);
            setBusy("");
          }
        }}
      >
        <label>
          {tr("Titre")}
          <input
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={120}
            autoFocus
            required
          />
        </label>
        <div>
          <strong>{tr("Guides")}</strong>
          <p className="muted small">
            {tr(
              "Les fichiers que tout le monde écoute : l'enregistrement, les voix isolées, le piano de chaque voix, un clic. Chaque fichier doit commencer au début de la chanson. WAV, AIFF, MP3, M4A, FLAC… : ils sont convertis avant l'envoi.",
            )}
          </p>
          <FilePicker files={files} onChange={setFiles} disabled={!!busy} />
        </div>
        {err && <div className="error-text">{err}</div>}
        {busy && <p className="muted">{busy}</p>}
        <button className="btn accent" disabled={!!busy || !title.trim() || !files.length}>
          {tr("Créer la chanson")}
        </button>
        <p className="muted small">
          {tr("Ensuite : les voix, les marqueurs et le tempo, sur la page de la chanson.")}
        </p>
      </form>
    </div>
  );
}

interface VoiceRow {
  id: string;
  name: string;
  guide: string;
  noteTime: string;
  note: string;
  /** other notes from the tools (kept) */
  rest: [number, number][];
  color?: string;
}
interface MarkerRow {
  time: string;
  label: string;
}

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 30) || "voix";

function EditSong({ id }: { id: string }) {
  const [full, setFull] = useState<ProjectFull | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState("");
  const [title, setTitle] = useState("");
  const [duration, setDuration] = useState("");
  const [voices, setVoices] = useState<VoiceRow[]>([]);
  const [markers, setMarkers] = useState<MarkerRow[]>([]);
  const [bpm, setBpm] = useState("");
  const [perBar, setPerBar] = useState("4");
  const [downbeat, setDownbeat] = useState("0");
  const [beatMap, setBeatMap] = useState<Meta["beats"]>(undefined);
  const [files, setFiles] = useState<Pending[]>([]);
  const [dirty, setDirty] = useState(false);

  const load = async () => {
    try {
      const f = await api.project(id);
      setFull(f);
      const p = f.project;
      const r = p.sampleRate;
      setTitle(p.title);
      setDuration(fmtTime(p.frames / r));
      setVoices(
        p.meta.pistes.map((x) => ({
          id: x.id,
          name: x.name,
          guide: x.guide ?? "",
          noteTime: x.notes?.length ? fmtTime(x.notes[0]![0] / r) : "",
          note: x.notes?.length ? noteName(x.notes[0]![1]) : "",
          rest: x.notes?.slice(1) ?? [],
          color: x.color,
        })),
      );
      setMarkers(
        [...p.meta.markers]
          .sort((a, b) => a.frame - b.frame)
          .map((m) => ({ time: fmtTime(m.frame / r), label: m.label })),
      );
      setBpm(p.meta.bpm ? String(p.meta.bpm) : "");
      setPerBar(String(p.meta.beatsPerBar ?? 4));
      setDownbeat(fmtTime((p.meta.beatFrame ?? 0) / r));
      setBeatMap(p.meta.beats);
      setDirty(false);
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, [id]);

  const used = useMemo(() => new Set(full?.tracks.map((t) => t.piste) ?? []), [full]);
  if (!full)
    return <div className="screen">{err ? <div className="card error">{err}</div> : "…"}</div>;
  const p = full.project;
  const rate = p.sampleRate;
  const edit =
    <T,>(set: (f: (x: T[]) => T[]) => void) =>
    (i: number, patch: Partial<T>) => {
      set((l) => l.map((x, j) => (j === i ? { ...x, ...patch } : x)));
      setDirty(true);
    };
  const editVoice = edit<VoiceRow>(setVoices);
  const editMarker = edit<MarkerRow>(setMarkers);

  /** the form -> title, frames and meta, or an error message */
  const collect = (): { title: string; frames: number; meta: Meta } | string => {
    const dur = parseTime(duration);
    if (!(dur > 0)) return tr("Durée illisible : écris par exemple 3:25 ou 205.");
    const pistes: Piste[] = [];
    const ids = new Set<string>();
    for (const v of voices) {
      if (!v.name.trim()) return tr("Chaque voix a besoin d'un nom.");
      let vid = v.id || slug(v.name);
      for (let k = 2; ids.has(vid); k++) vid = `${slug(v.name)}-${k}`;
      ids.add(vid);
      const notes: [number, number][] = [];
      if (v.note.trim()) {
        const midi = parseNote(v.note);
        if (!Number.isFinite(midi))
          return tr(
            "Note de départ illisible pour « {name} » : écris par exemple C4, F#3 ou Bb4.",
            {
              name: v.name,
            },
          );
        const at = v.noteTime.trim() ? parseTime(v.noteTime) : 0;
        if (!Number.isFinite(at))
          return tr("Moment de la note illisible pour « {name} ».", { name: v.name });
        notes.push([Math.round(at * rate), midi]);
      }
      pistes.push({
        id: vid,
        name: v.name.trim(),
        ...(v.guide ? { guide: v.guide } : {}),
        ...(v.color ? { color: v.color } : {}),
        ...(notes.length || v.rest.length ? { notes: [...notes, ...v.rest] } : {}),
      });
    }
    const ms: Meta["markers"] = [];
    for (const m of markers) {
      const at = parseTime(m.time);
      if (!Number.isFinite(at))
        return tr("Moment illisible pour le marqueur « {label} ».", { label: m.label });
      ms.push({ frame: Math.round(at * rate), label: m.label.trim() });
    }
    ms.sort((a, b) => a.frame - b.frame);
    const meta: Meta = { ...p.meta, pistes, markers: ms };
    delete meta.bpm;
    delete meta.beatsPerBar;
    delete meta.beatFrame;
    delete meta.beats;
    if (bpm.trim()) {
      const b = Number(bpm.replace(",", "."));
      if (!(b > 20 && b < 400))
        return tr("Tempo illisible : un nombre de battements par minute, par exemple 96.");
      const d = parseTime(downbeat || "0");
      if (!Number.isFinite(d)) return tr("Premier temps illisible.");
      meta.bpm = b;
      meta.beatsPerBar = Math.max(1, Math.min(16, Math.round(Number(perBar) || 4)));
      meta.beatFrame = Math.round(d * rate);
    }
    if (beatMap?.length) {
      meta.beats = beatMap;
      meta.beatsPerBar = Math.max(1, Math.min(16, Math.round(Number(perBar) || 4)));
    }
    return { title: title.trim() || p.title, frames: Math.round(dur * rate), meta };
  };

  const save = async () => {
    const c = collect();
    if (typeof c === "string") return setErr(c);
    setErr("");
    try {
      await api.patchProject(id, c);
      setMsg(tr("Enregistré."));
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
  };

  const patchRef = async (
    r: Ref,
    b: Partial<Pick<Ref, "name" | "kind" | "gainDb" | "muted" | "startFrame">>,
  ) => {
    try {
      const { ref } = await api.patchRef(r.id, b);
      setFull((f) => (f ? { ...f, refs: f.refs.map((x) => (x.id === r.id ? ref : x)) } : f));
    } catch (x) {
      setErr((x as Error).message);
    }
  };

  return (
    <div className="screen song-editor">
      <p>
        <a href="#/admin">← {tr("Admin")}</a> ·{" "}
        <a href={`#/p/${id}`}>{tr("Ouvrir dans le studio")}</a>
      </p>
      <h1>{p.title}</h1>
      {err && <div className="card error">{err}</div>}

      <h2>{tr("Chanson")}</h2>
      <div className="card form">
        <label>
          {tr("Titre")}
          <input
            value={title}
            maxLength={120}
            onChange={(e) => {
              setTitle(e.target.value);
              setDirty(true);
            }}
          />
        </label>
        <label>
          {tr("Durée (min:s)")}
          <input
            value={duration}
            inputMode="decimal"
            onChange={(e) => {
              setDuration(e.target.value);
              setDirty(true);
            }}
          />
        </label>
        <label className="check">
          <input
            type="checkbox"
            checked={p.archived}
            onChange={async (e) => {
              try {
                await api.patchProject(id, { archived: e.target.checked });
                await load();
              } catch (x) {
                setErr((x as Error).message);
              }
            }}
          />
          {tr("Archivée (cachée aux chanteurs)")}
        </label>
      </div>

      <h2>{tr("Guides")}</h2>
      <div className="card">
        {full.refs.length === 0 && <p className="muted">{tr("Aucun guide.")}</p>}
        <div className="table-wrap">
          <table className="table">
            {full.refs.length > 0 && (
              <thead>
                <tr>
                  <th>{tr("Nom")}</th>
                  <th>{tr("Type")}</th>
                  <th>{tr("Début (s)")}</th>
                  <th>{tr("Volume (dB)")}</th>
                  <th>{tr("Coupé")}</th>
                  <th>{tr("Durée")}</th>
                  <th />
                </tr>
              </thead>
            )}
            <tbody>
              {full.refs.map((r) => (
                <tr key={r.id}>
                  <td>
                    <input
                      defaultValue={r.name}
                      maxLength={60}
                      onBlur={(e) =>
                        e.target.value !== r.name && void patchRef(r, { name: e.target.value })
                      }
                    />
                  </td>
                  <td>
                    <select
                      value={r.kind}
                      onChange={(e) => void patchRef(r, { kind: e.target.value })}
                    >
                      {(REF_KINDS as readonly string[]).includes(r.kind) ? null : (
                        <option value={r.kind}>{r.kind}</option>
                      )}
                      {REF_KINDS.map((k) => (
                        <option key={k} value={k}>
                          {kindLabel(k)}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      className="num"
                      defaultValue={String(+(r.startFrame / rate).toFixed(3))}
                      inputMode="decimal"
                      title={tr(
                        "Où le fichier commence sur la chanson (négatif s'il commence avant)",
                      )}
                      onBlur={(e) => {
                        const s = Number(e.target.value.replace(",", "."));
                        if (Number.isFinite(s) && Math.round(s * rate) !== r.startFrame)
                          void patchRef(r, { startFrame: Math.round(s * rate) });
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="num"
                      defaultValue={String(r.gainDb)}
                      inputMode="decimal"
                      onBlur={(e) => {
                        const g = Number(e.target.value.replace(",", "."));
                        if (Number.isFinite(g) && g !== r.gainDb) void patchRef(r, { gainDb: g });
                      }}
                    />
                  </td>
                  <td>
                    <input
                      type="checkbox"
                      checked={r.muted}
                      title={tr("Coupé par défaut dans le mix d'écoute")}
                      onChange={(e) => void patchRef(r, { muted: e.target.checked })}
                    />
                  </td>
                  <td className="muted small">{fmtTime(r.frames / rate)}</td>
                  <td>
                    <button
                      className="btn small danger"
                      onClick={async () => {
                        if (
                          !window.confirm(tr("Supprimer le guide « {name} » ?", { name: r.name }))
                        )
                          return;
                        try {
                          await api.deleteRef(r.id);
                          setVoices((l) =>
                            l.map((v) => (v.guide === r.id ? { ...v, guide: "" } : v)),
                          );
                          await load();
                        } catch (x) {
                          setErr((x as Error).message);
                        }
                      }}
                    >
                      {tr("Supprimer")}
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted small">
          {tr("Ajouter des guides (ils doivent commencer au début de la chanson) :")}
        </p>
        <FilePicker files={files} onChange={setFiles} disabled={!!busy} />
        {files.length > 0 && (
          <button
            className="btn accent"
            disabled={!!busy}
            onClick={async () => {
              setErr("");
              try {
                await sendGuides(id, rate, files, full.refs.length, setBusy);
                setFiles([]);
                setBusy("");
                await load();
              } catch (x) {
                setErr((x as Error).message);
                setBusy("");
              }
            }}
          >
            {tr("Envoyer {n} fichier(s)", { n: files.length })}
          </button>
        )}
        {busy && <p className="muted">{busy}</p>}
      </div>

      <h2>{tr("Voix")}</h2>
      <div className="card">
        <p className="muted small">
          {tr(
            "Les voix de l'arrangement. Chaque chanteur ajoute celle qu'il chante. Le guide est le fichier joué avec « Note de départ » et mis en avant pour cette voix.",
          )}
        </p>
        <div className="table-wrap">
          <table className="table">
            {voices.length > 0 && (
              <thead>
                <tr>
                  <th>{tr("Nom")}</th>
                  <th>{tr("Guide")}</th>
                  <th>{tr("Note de départ")}</th>
                  <th>{tr("à (min:s)")}</th>
                  <th />
                </tr>
              </thead>
            )}
            <tbody>
              {voices.map((v, i) => (
                <tr key={i}>
                  <td>
                    <input
                      value={v.name}
                      maxLength={60}
                      onChange={(e) => editVoice(i, { name: e.target.value })}
                    />
                  </td>
                  <td>
                    <select
                      value={v.guide}
                      onChange={(e) => editVoice(i, { guide: e.target.value })}
                    >
                      <option value="">—</option>
                      {full.refs.map((r) => (
                        <option key={r.id} value={r.id}>
                          {r.name}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <input
                      className="num"
                      value={v.note}
                      placeholder="C4"
                      onChange={(e) => editVoice(i, { note: e.target.value })}
                    />
                    {v.rest.length > 0 && <span className="muted small"> +{v.rest.length}</span>}
                  </td>
                  <td>
                    <input
                      className="num"
                      value={v.noteTime}
                      placeholder="0:00"
                      onChange={(e) => editVoice(i, { noteTime: e.target.value })}
                    />
                  </td>
                  <td className="nowrap">
                    <button
                      className="btn small ghost"
                      title={tr("Monter")}
                      disabled={i === 0}
                      onClick={() => {
                        setVoices((l) => {
                          const c = [...l];
                          [c[i - 1], c[i]] = [c[i]!, c[i - 1]!];
                          return c;
                        });
                        setDirty(true);
                      }}
                    >
                      ↑
                    </button>
                    <button
                      className="btn small danger"
                      disabled={used.has(v.id)}
                      title={
                        used.has(v.id)
                          ? tr("Des chanteurs ont déjà des pistes sur cette voix")
                          : tr("Supprimer")
                      }
                      onClick={() => {
                        setVoices((l) => l.filter((_, j) => j !== i));
                        setDirty(true);
                      }}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          className="btn small"
          onClick={() => {
            setVoices((l) => [
              ...l,
              { id: "", name: "", guide: "", note: "", noteTime: "", rest: [] },
            ]);
            setDirty(true);
          }}
        >
          + {tr("Voix")}
        </button>
      </div>

      <h2>{tr("Marqueurs")}</h2>
      <div className="card">
        <div className="table-wrap">
          <table className="table">
            <tbody>
              {markers.map((m, i) => (
                <tr key={i}>
                  <td>
                    <input
                      className="num"
                      value={m.time}
                      placeholder="0:00"
                      aria-label={tr("Moment (min:s)")}
                      onChange={(e) => editMarker(i, { time: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      value={m.label}
                      maxLength={40}
                      placeholder={tr("Couplet 1")}
                      aria-label={tr("Nom du marqueur")}
                      onChange={(e) => editMarker(i, { label: e.target.value })}
                    />
                  </td>
                  <td>
                    <button
                      className="btn small danger"
                      title={tr("Supprimer")}
                      onClick={() => {
                        setMarkers((l) => l.filter((_, j) => j !== i));
                        setDirty(true);
                      }}
                    >
                      ✕
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <button
          className="btn small"
          onClick={() => {
            setMarkers((l) => [...l, { time: l.length ? "" : "0:00", label: "" }]);
            setDirty(true);
          }}
        >
          + {tr("Marqueur")}
        </button>
      </div>

      <h2>{tr("Tempo (décompte)")}</h2>
      <div className="card form">
        {beatMap?.length ? (
          <p>
            {tr(
              "Carte des temps importée ({n} temps) : le décompte suit les changements de tempo.",
              {
                n: beatMap.length,
              },
            )}{" "}
            <button
              className="btn small"
              onClick={() => {
                setBeatMap(undefined);
                setDirty(true);
              }}
            >
              {tr("Remplacer par un tempo fixe")}
            </button>
          </p>
        ) : (
          <>
            <p className="muted small">
              {tr(
                "Facultatif : il permet le décompte avant d'enregistrer. Laisse vide pour ne pas en avoir.",
              )}
            </p>
            <div className="row">
              <label>
                {tr("Battements par minute")}
                <input
                  className="num"
                  value={bpm}
                  inputMode="decimal"
                  placeholder="96"
                  onChange={(e) => {
                    setBpm(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <label>
                {tr("Temps par mesure")}
                <input
                  className="num"
                  value={perBar}
                  inputMode="numeric"
                  onChange={(e) => {
                    setPerBar(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
              <label>
                {tr("Un premier temps de mesure à (min:s)")}
                <input
                  className="num"
                  value={downbeat}
                  onChange={(e) => {
                    setDownbeat(e.target.value);
                    setDirty(true);
                  }}
                />
              </label>
            </div>
          </>
        )}
      </div>

      <div className="song-save row">
        <button className="btn accent" disabled={!dirty} onClick={() => void save()}>
          {tr("Enregistrer")}
        </button>
        {dirty ? (
          <span className="muted small">{tr("Modifications non enregistrées")}</span>
        ) : (
          msg && <span className="muted small">{msg}</span>
        )}
      </div>
    </div>
  );
}
