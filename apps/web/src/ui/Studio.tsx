/**
 * The studio of one song: guides and everyone's validated voices in a personal monitor mix (with
 * listening effects), the singer's own tracks with their takes, recording (starting note, count-in,
 * level checks), comping, import/export, validation.
 */
import { toast } from "./toast";
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  api,
  type Comp,
  type Me,
  type Mix,
  type ProjectFull,
  type Ref,
  type Take,
  type Track,
} from "../api";
import { Engine, type LaneMix } from "../audio/engine";
import { Peaks } from "../audio/peaks";
import {
  loadAudio,
  encodeWav24,
  encodeWav24Stereo,
  toMono,
  monoBuffer,
  decodeAudioFile,
  soundExtent,
} from "../audio/wav";
import {
  clearRange,
  dropSlivers,
  normalize,
  pickAt,
  renderComp,
  setRange,
  takeColor,
  type TakeAudio,
} from "../audio/comp";
import { loadAdjust, loadLatency } from "../audio/latency";
import { alignNear, alignTo } from "../audio/align";
import { barStarts, countIn } from "../audio/countin";
import {
  FX_FLAT,
  FX_VOICE,
  MASTER_DEFAULT,
  noteName,
  type LaneFx,
  type MasterFx,
} from "../audio/fx";
import {
  analyze,
  autoTrimDb,
  gated,
  gating,
  GATE_TEXT,
  verdict,
  type Level,
} from "../audio/levels";
import { TimeCanvas, fmtTime, type View } from "./TimeCanvas";
import { drawComp, drawOverview, drawRuler, drawTake, drawWave, setBonus, type Sel } from "./draw";
import { Modal } from "./Modal";
import { Menu, type MenuItem, type MenuState } from "./Menu";
import { LaneFxPanel, MasterPanel } from "./FxPanel";
import { TutoLink } from "./TutoLink";
import { loadJson, loadPrefs, savePrefs, saveJson, type Prefs } from "./prefs";

type Loaded = { buffer: AudioBuffer; peaks: Peaks; level: Level | null };
type TakeA = TakeAudio & { peaks: Peaks; level: Level };
type CompA = { key: string; data: Float32Array; buffer: AudioBuffer; peaks: Peaks; level: Level };

type LaneDef =
  | { kind: "mix"; id: string; mix: Mix }
  | { kind: "ref"; id: string; ref: Ref }
  | { kind: "track"; id: string; track: Track; editable: boolean; live: boolean };

type ModalState =
  | { kind: "add" }
  | { kind: "validate"; track: Track }
  | { kind: "dup"; track: Track; a: number; b: number }
  | { kind: "move"; track: Track; take: Take }
  | { kind: "downloads" }
  | { kind: "confirm"; title: string; text: string; ok: () => Promise<void> | void }
  | null;

const RULER_H = 30;
const OVERVIEW_H = 24;
const LANE_H = 58;
/** songs longer than this load a muted lane only when it is listened to */
const LAZY_S = 90;
const WAIT_TEXT = "coupée : chargée quand tu l'écoutes (M ou S)";
const TAKE_H = 42;
const KIND_ICON: Record<string, string> = {
  record: "💿",
  voices: "🎤",
  notes: "🎹",
  click: "🥁",
  guide: "🎧",
};

/** Text colour readable on a singer's colour. */
/**
 * References sharing a name prefix ("Disque · voix lead", "Disque · batterie"...) form a group named after it,
 * when there are at least 2 of them; others (the maquette, the click) stay alone. ref id -> group name.
 */
function refGroups(refs: { id: string; name: string }[]): Map<string, string> {
  const pre = (n: string) => (n.includes(" · ") ? n.split(" · ")[0]!.trim() : "");
  const count = new Map<string, number>();
  for (const r of refs) if (pre(r.name)) count.set(pre(r.name), (count.get(pre(r.name)) ?? 0) + 1);
  const out = new Map<string, string>();
  for (const r of refs) if ((count.get(pre(r.name)) ?? 0) >= 2) out.set(r.id, pre(r.name));
  return out;
}

export function fgFor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? "#16161d" : "#ffffff";
}
/** Waveform colour: the singer's colour, darkened when too light to read on white. */
function waveColor(hex: string): string {
  const n = parseInt(hex.slice(1), 16);
  let [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  if (0.299 * r + 0.587 * g + 0.114 * b > 170)
    [r, g, b] = [r * 0.72, g * 0.72, b * 0.72].map(Math.round) as [number, number, number];
  return `rgb(${r},${g},${b})`;
}

export function Studio({ projectId, me }: { projectId: string; me: Me }) {
  const [full, setFull] = useState<ProjectFull | null>(null);
  const [err, setErr] = useState("");
  const [status, setStatus] = useState("");
  const [warn, setWarn] = useState("");
  const [tick, bumpNow] = useReducer((n: number) => n + 1, 0);
  // loads finishing together → one re-render per frame
  const bumpQueued = useRef(false);
  const bump = useCallback(() => {
    if (bumpQueued.current) return;
    bumpQueued.current = true;
    requestAnimationFrame(() => {
      bumpQueued.current = false;
      bumpNow();
    });
  }, []);
  const engine = useRef<Engine | null>(null);
  const media = useRef(new Map<string, Loaded>());
  const takes = useRef(new Map<string, TakeA>());
  const loadingTakes = useRef(new Set<string>());
  const comps = useRef(new Map<string, CompA>());
  const mixKey = `poprecord.mix.${projectId}.${me.singer?.id ?? "admin"}`;
  const [mixState, setMixState] = useState<Record<string, Partial<LaneMix>>>(() =>
    loadJson(mixKey, {}),
  );
  const [masterFx, setMasterFx] = useState<MasterFx>(() => ({
    ...MASTER_DEFAULT,
    ...loadJson<Partial<MasterFx>>(`${mixKey}.master`, {}),
  }));
  // my mix is also kept on the server (per song and singer): the same in any browser. The newest of
  // the two wins on load; every change is saved here at once and sent there a moment later.
  const mixSynced = useRef<string | null>(null);
  useEffect(() => {
    if (!me.singer) return;
    let off = false;
    api.myMix(projectId).then(
      (r) => {
        if (off) return;
        const localAt = Number(localStorage.getItem(`${mixKey}.at`) ?? 0);
        if (r && r.updatedAt > localAt) {
          const lanes = r.lanes as Record<string, Partial<LaneMix>>;
          const master = { ...MASTER_DEFAULT, ...(r.master as Partial<MasterFx>) };
          mixSynced.current = JSON.stringify({ lanes, master });
          setMixState(lanes);
          setMasterFx(master);
          saveJson(mixKey, lanes);
          saveJson(`${mixKey}.master`, master);
          localStorage.setItem(`${mixKey}.at`, String(r.updatedAt));
        } else {
          // this browser's mix is newer (or the server has none): send it
          mixSynced.current = r ? JSON.stringify({ lanes: r.lanes, master: r.master }) : "";
          const body = {
            lanes: mixState as Record<string, unknown>,
            master: masterFx as unknown as Record<string, unknown>,
          };
          const j = JSON.stringify(body);
          if (j !== mixSynced.current && (Object.keys(mixState).length || r))
            api.saveMyMix(projectId, body).then(
              (x) => {
                mixSynced.current = j;
                localStorage.setItem(`${mixKey}.at`, String(x.updatedAt));
              },
              () => {},
            );
        }
      },
      () => {
        mixSynced.current = "";
      },
    );
    return () => {
      off = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, me.singer?.id]);
  useEffect(() => {
    if (!me.singer || mixSynced.current === null) return;
    const body = {
      lanes: mixState as Record<string, unknown>,
      master: masterFx as unknown as Record<string, unknown>,
    };
    const j = JSON.stringify(body);
    if (j === mixSynced.current) return;
    localStorage.setItem(`${mixKey}.at`, String(Date.now()));
    const h = window.setTimeout(() => {
      api.saveMyMix(projectId, body).then(
        (r) => {
          mixSynced.current = j;
          localStorage.setItem(`${mixKey}.at`, String(r.updatedAt));
        },
        () => {
          /* offline: kept in this browser, sent with the next change */
        },
      );
    }, 1500);
    return () => clearTimeout(h);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mixState, masterFx]);
  const [prefs, setPrefsState] = useState<Prefs>(loadPrefs);
  const setPrefs = (p: Partial<Prefs>) => {
    const n = { ...prefs, ...p };
    setPrefsState(n);
    savePrefs(n);
  };
  const [view, setView] = useState<View>({ start: 0, fpp: 2000 });
  const viewRef = useRef(view);
  viewRef.current = view;
  const [sel, setSel] = useState<Sel | null>(null);
  const [drag, setDrag] = useState<{ lane: string; a: number; b: number } | null>(null);
  /** the take that drags move (instead of picking a zone), and the shift being dragged */
  const [moving, setMoving] = useState<string | null>(null);
  const [moveD, setMoveD] = useState(0);
  const [loop, setLoop] = useState(false);
  const [armed, setArmed] = useState<string | null>(null);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  /** people whose tracks are folded into one line (per song, remembered on this device) */
  const foldKey = `poprecord.fold.${projectId}`;
  const [folded, setFoldedState] = useState<Record<string, boolean>>(() => loadJson(foldKey, {}));
  const setFolded = (n: Record<string, boolean>) => {
    setFoldedState(n);
    saveJson(foldKey, n);
  };
  const [fxOpen, setFxOpen] = useState<string | null>(null);
  const [rec, setRec] = useState<"idle" | "rec" | "saving">("idle");
  const [clipLive, setClipLive] = useState(false);
  const [gateLive, setGateLive] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [mixSel, setMixSel] = useState<string | null>(null);
  const [modal, setModal] = useState<ModalState>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const [trackLabel, setTrackLabel] = useState("");
  const [pending, setPending] = useState<null | { retry: () => Promise<void> }>(null);
  const lanesRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef<HTMLDivElement>(null);
  const timeRef = useRef<HTMLSpanElement>(null);
  const levelRef = useRef<HTMLSpanElement>(null);
  const outRef = useRef<HTMLSpanElement>(null);
  const cueRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const importFor = useRef<{ track: Track; from?: Take } | null>(null);
  const recState = useRef<{ track: Track; punch: Sel; lat: number } | null>(null);
  /** what the count-in overlay shows: context times of the note, the clicks, the recording point */
  const cue = useRef<{
    note: number | null;
    noteName: string;
    clicks: number[];
    recAt: number;
  } | null>(null);
  const playFrom = useRef(0);
  const patchTimers = useRef(new Map<string, number>());
  const rate = full?.project.sampleRate ?? 48000;
  const frames = full?.project.frames ?? 0;

  const reload = useCallback(async () => {
    const f = await api.project(projectId);
    setFull(f);
    return f;
  }, [projectId]);
  useEffect(() => {
    reload().catch((e: Error) => setErr(e.message));
  }, [reload]);

  // ---------- engine ----------
  useEffect(() => {
    if (!full || engine.current) return;
    const e = new Engine(full.project.sampleRate);
    e.onEnded = () => setPlaying(false);
    engine.current = e;
    bump();
  }, [full]);
  useEffect(
    () => () => {
      const e = engine.current;
      engine.current = null;
      void e?.close();
    },
    [],
  );
  useEffect(() => {
    engine.current?.setMaster(masterFx);
  }, [masterFx, tick]);
  useEffect(() => {
    engine.current?.setEffects(prefs.effects);
  }, [prefs.effects, tick]);
  // lag watch while playing: audio clock falling behind the wall clock (audio thread overloaded),
  // or a choppy display → effects off once, with a message (never while recording)
  const lag = useRef({ wall0: 0, ctx0: 0, long: 0, jank: 0, last: 0, since: 0, done: false });
  const autoLight = useRef<(why: string) => void>(() => {});
  autoLight.current = (why: string) => {
    if (lag.current.done || !prefs.effects || rec !== "idle") return;
    lag.current.done = true;
    setPrefs({ effects: false });
    setWarn(
      `⚡ Ton navigateur avait du mal à suivre (${why}) : effets d'écoute coupés pour alléger. Rallume-les avec « ✨ Effets » si tout va bien.`,
    );
  };

  // ---------- lanes ----------
  const pistes = full?.project.meta.pistes ?? [];
  const pisteName = useCallback(
    (id: string) => pistes.find((p) => p.id === id)?.name ?? id,
    [pistes],
  );
  const mixes = full?.mixes ?? [];
  const mix = mixes.find((m) => m.id === mixSel) ?? mixes[mixes.length - 1] ?? null;
  const lanes = useMemo<LaneDef[]>(() => {
    if (!full) return [];
    const out: LaneDef[] = [];
    if (mix) out.push({ kind: "mix", id: "mix", mix });
    const groups = refGroups(full.refs);
    const done = new Set<string>();
    for (const r of full.refs) {
      if (done.has(r.id)) continue;
      const g = groups.get(r.id);
      const members = g ? full.refs.filter((x) => groups.get(x.id) === g) : [r];
      for (const x of members) {
        done.add(x.id);
        out.push({ kind: "ref", id: `ref:${x.id}`, ref: x });
      }
    }
    const others = full.tracks
      .filter((x) => !x.mine)
      .sort((x, y) => x.singer.name.localeCompare(y.singer.name, "fr"));
    for (const t of others)
      out.push({ kind: "track", id: `trk:${t.id}`, track: t, editable: me.admin, live: !!t.takes });
    for (const t of full.tracks.filter((x) => x.mine))
      out.push({ kind: "track", id: `trk:${t.id}`, track: t, editable: true, live: true });
    return out;
  }, [full, mix, me.admin]);
  const refGroup = useMemo(() => refGroups(full?.refs ?? []), [full]);
  const myTracks = useMemo(() => (full?.tracks ?? []).filter((t) => t.mine), [full]);
  useEffect(() => {
    if (!armed && myTracks.length === 1) setArmed(myTracks[0]!.id);
  }, [armed, myTracks]);
  const clickLanes = lanes.filter((l) => l.kind === "ref" && l.ref.kind === "click");

  // the guide of a voice I sing is on by default, even when the reference is muted for everyone else
  const myGuides = useMemo(
    () => new Set(myTracks.map((t) => pistes.find((p) => p.id === t.piste)?.guide).filter(Boolean)),
    [myTracks, pistes],
  );
  const defaultMix = (l: LaneDef): LaneMix => {
    if (l.kind === "ref")
      return {
        gainDb: l.ref.gainDb,
        muted: l.ref.muted && !myGuides.has(l.ref.id),
        solo: false,
        pan: 0,
        fx: { ...FX_FLAT },
      };
    if (l.kind === "mix")
      return { gainDb: 0, muted: true, solo: false, pan: 0, fx: { ...FX_FLAT } };
    return { gainDb: 0, muted: !l.track.mine, solo: false, pan: 0, fx: { ...FX_VOICE } };
  };
  const presetOf = (l: LaneDef): LaneFx => (l.kind === "track" ? FX_VOICE : FX_FLAT);
  const mixOf = (l: LaneDef): LaneMix => {
    const d = defaultMix(l);
    const s = mixState[l.id] ?? {};
    return { ...d, ...s, fx: { ...d.fx!, ...(s.fx ?? {}) } };
  };
  const setLaneMix = (l: LaneDef, m: Partial<LaneMix>) => {
    const n = { ...mixState, [l.id]: { ...mixOf(l), ...m } };
    setMixState(n);
    saveJson(mixKey, n);
  };
  const setMaster = (m: MasterFx) => {
    setMasterFx(m);
    saveJson(`${mixKey}.master`, m);
  };

  // ---------- loading audio ----------
  // a long song holds ~40-70 MB of decoded audio per lane: there, a muted lane is only fetched and
  // decoded once someone listens to it (unmute or solo); short songs load everything
  const longest = Math.max(frames, ...(full?.refs ?? []).map((r) => r.startFrame + r.frames));
  const lazy = longest > rate * LAZY_S;
  const audible = (l: LaneDef, anySolo: boolean) => {
    const m = mixOf(l);
    return anySolo ? m.solo : !m.muted;
  };
  const waits = (l: LaneDef, url: string | undefined) =>
    lazy &&
    !!url &&
    !media.current.has(url) &&
    !audible(
      l,
      lanes.some((x) => mixOf(x).solo),
    );
  useEffect(() => {
    const e = engine.current;
    if (!full || !e) return;
    const solo = lanes.some((l) => mixOf(l).solo);
    const skip = (l: LaneDef) => lazy && !audible(l, solo);
    const want = (url: string, voice: boolean) => {
      if (media.current.has(url)) return;
      media.current.set(url, {
        buffer: null as unknown as AudioBuffer,
        peaks: null as unknown as Peaks,
        level: null,
      });
      loadAudio(e.ctx, url).then(
        (b) => {
          const pk = Peaks.fromBuffer(b);
          media.current.set(url, { buffer: b, peaks: pk, level: voice ? pk.level() : null });
          bump();
        },
        (x: Error) => {
          media.current.delete(url);
          setStatus(`Audio non chargé : ${x.message}`);
        },
      );
    };
    for (const l of lanes) {
      if (skip(l)) continue;
      if (l.kind === "ref") want(l.ref.url, false);
      else if (l.kind === "mix") want(l.mix.url, false);
    }
    for (const l of lanes) {
      if (l.kind !== "track") continue;
      const t = l.track;
      if (t.takes) {
        for (const k of t.takes) {
          if (takes.current.has(k.id) || loadingTakes.current.has(k.id)) continue;
          loadingTakes.current.add(k.id);
          loadAudio(e.ctx, k.url).then(
            (b) => {
              const data = toMono(b);
              const pk = Peaks.of(data);
              takes.current.set(k.id, {
                id: k.id,
                startFrame: k.startFrame,
                data,
                peaks: pk,
                level: pk.level(),
              });
              loadingTakes.current.delete(k.id);
              bump();
            },
            (x: Error) => {
              loadingTakes.current.delete(k.id);
              setStatus(`Prise non chargée : ${x.message}`);
            },
          );
        }
      } else {
        const v = t.versions[t.versions.length - 1];
        if (v && !skip(l)) want(v.url, true);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [full, mix, tick, mixState, lanes]);

  // ---------- comps + engine lanes ----------
  const compOf = (t: Track): CompA | null => {
    const e = engine.current;
    if (!e || !t.takes) return null;
    // wait for every take the comp uses (no half-rendered intermediate comps)
    if (t.comp.segments.some((s) => !takes.current.has(s.take))) return null;
    const key = JSON.stringify(t.comp) + t.takes.map((k) => `${k.id}@${k.startFrame}`).join();
    const have = comps.current.get(t.id);
    if (have && have.key === key) return have;
    const m = new Map<string, TakeAudio>();
    for (const k of t.takes) {
      const a = takes.current.get(k.id);
      if (a) m.set(k.id, { ...a, startFrame: k.startFrame });
    }
    const data = renderComp(t.comp, m, frames, rate);
    const pk = Peaks.of(data);
    const c = { key, data, buffer: monoBuffer(e.ctx, data, rate), peaks: pk, level: pk.level() };
    comps.current.set(t.id, c);
    return c;
  };
  const laneAudio = (
    l: LaneDef,
  ): { buffer: AudioBuffer | null; peaks: Peaks | null; start: number; trim: number | null } => {
    if (l.kind === "ref") {
      const a = media.current.get(l.ref.url);
      return {
        buffer: a?.buffer ?? null,
        peaks: a?.peaks ?? null,
        start: l.ref.startFrame,
        trim: null,
      };
    }
    if (l.kind === "mix") {
      const a = media.current.get(l.mix.url);
      return { buffer: a?.buffer ?? null, peaks: a?.peaks ?? null, start: 0, trim: null };
    }
    if (l.live) {
      const c = compOf(l.track);
      return {
        buffer: c?.buffer ?? null,
        peaks: c?.peaks ?? null,
        start: 0,
        trim: c && l.track.comp.segments.length ? autoTrimDb(c.level) : 0,
      };
    }
    const v = l.track.versions[l.track.versions.length - 1];
    const a = v ? media.current.get(v.url) : undefined;
    return {
      buffer: a?.buffer ?? null,
      peaks: a?.peaks ?? null,
      start: 0,
      trim: a?.level ? autoTrimDb(a.level) : 0,
    };
  };
  const laneIdsRef = useRef(new Set<string>());
  useEffect(() => {
    const e = engine.current;
    if (!e) return;
    const ids = new Set<string>();
    for (const l of lanes) {
      const a = laneAudio(l);
      const m = mixOf(l);
      const recording =
        rec === "rec" && l.kind === "track" && l.track.id === recState.current?.track.id;
      e.setLane(
        l.id,
        a.buffer,
        a.start,
        recording ? { ...m, muted: true, solo: false } : m,
        a.trim ?? 0,
      );
      ids.add(l.id);
    }
    for (const id of laneIdsRef.current) if (!ids.has(id)) e.removeLane(id);
    laneIdsRef.current = ids;
    e.commit();
  });

  // ---------- view ----------
  const headW = () => headRef.current?.offsetWidth ?? 200;
  const canvasW = () => Math.max(100, (lanesRef.current?.clientWidth ?? 800) - headW());
  const fit = useCallback(() => {
    if (!frames) return;
    setView({ start: 0, fpp: (frames * 1.02) / canvasW() });
  }, [frames]);
  useEffect(() => {
    if (full) fit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!full]);
  /** new view at `fpp` keeping frame `around` (default: the play position) where it is on screen;
   * a play position off screen comes to the middle */
  const zoomTo = (v: View, fpp: number, around?: number): View => {
    const w = canvasW();
    const pos = engine.current?.position();
    const c = around ?? pos ?? v.start + (w * v.fpp) / 2;
    const onScreen = c >= v.start && c <= v.start + w * v.fpp;
    const x = onScreen ? (c - v.start) / v.fpp : w / 2;
    return { fpp, start: Math.max(0, c - x * fpp) };
  };
  const zoom = (k: number, around?: number) =>
    setView((v) => zoomTo(v, Math.min((frames * 1.5) / canvasW(), Math.max(8, v.fpp * k)), around));
  /** scroll so that frame f is at the middle of the screen */
  const centerOn = (f: number) =>
    setView((v) => {
      const span = canvasW() * v.fpp;
      return { ...v, start: Math.max(0, Math.min(frames - span / 2, f - span / 2)) };
    });
  // zoom slider: 0 = whole song .. 1000 = closest (8 frames per pixel), logarithmic
  const fppMax = () => (frames * 1.02) / canvasW();
  const zoomPos = (fpp: number) => {
    const hi = fppMax();
    return hi <= 8 ? 0 : Math.round((1000 * Math.log(hi / fpp)) / Math.log(hi / 8));
  };
  const setZoomPos = (p: number) =>
    setView((v) => {
      const hi = fppMax();
      return zoomTo(v, hi * Math.pow(8 / hi, p / 1000));
    });
  const ovDrag = useRef<{ start: number; inside: boolean } | null>(null);
  useEffect(() => {
    const el = lanesRef.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      const v = viewRef.current;
      if (e.ctrlKey || e.metaKey) {
        e.preventDefault();
        const f = v.start + (e.clientX - el.getBoundingClientRect().left - headW()) * v.fpp;
        zoom(e.deltaY > 0 ? 1.25 : 0.8, f);
      } else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) {
        e.preventDefault();
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        setView((v2) => ({ ...v2, start: Math.max(0, v2.start + d * v2.fpp) }));
      }
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!full, frames]);

  // playhead, clock, meters, count-in overlay
  useEffect(() => {
    let raf = 0;
    const meter = (el: HTMLSpanElement | null, peak: number) => {
      if (!el) return;
      const d = peak > 0 ? 20 * Math.log10(peak) : -90;
      el.style.width = `${Math.max(0, Math.min(100, ((d + 60) / 60) * 100))}%`;
      el.classList.toggle("hot", d > -1);
    };
    const loopFn = () => {
      const e = engine.current;
      if (e && playheadRef.current) {
        const pos = e.position();
        const v = viewRef.current;
        const px = headW() + (pos - v.start) / v.fpp;
        playheadRef.current.style.transform = `translateX(${px}px)`;
        playheadRef.current.style.visibility = px < headW() ? "hidden" : "visible";
        if (timeRef.current) timeRef.current.textContent = fmtTime(pos, rate);
        meter(levelRef.current, e.level);
        meter(outRef.current, e.master.peak());
        if (e.capturing && e.recPeak >= 0.99) setClipLive(true);
        if (e.capturing && e.gate && gated(e.gate.result())) setGateLive(true);
        const lw = lag.current;
        const nowMs = performance.now();
        if (e.playing && e.ctx.state === "running") {
          if (lw.since === 0) lw.since = nowMs;
          // measure from 1.5 s after the start (the audio device's own start-up is not a lag)
          if (nowMs - lw.since < 1500) lw.wall0 = 0;
          else if (lw.wall0 === 0)
            Object.assign(lw, { wall0: nowMs, ctx0: e.ctx.currentTime, long: 0 });
          else if (nowMs - lw.last > 90) lw.long++;
          if (lw.wall0 && nowMs - lw.wall0 > 4000) {
            const ratio = (e.ctx.currentTime - lw.ctx0) / ((nowMs - lw.wall0) / 1000);
            lw.jank = lw.long >= 10 ? lw.jank + 1 : 0;
            if (ratio < 0.95)
              autoLight.current(`le son prenait du retard (${Math.round((1 - ratio) * 100)} %)`);
            else if (lw.jank >= 2) autoLight.current("l'affichage saccadait");
            Object.assign(lw, { wall0: nowMs, ctx0: e.ctx.currentTime, long: 0 });
          }
        } else Object.assign(lw, { wall0: 0, since: 0, jank: 0 });
        lw.last = nowMs;
        if (e.playing) {
          const w = canvasW();
          if (pos > v.start + w * v.fpp * 0.97 || pos < v.start)
            setView((v2) => ({ ...v2, start: Math.max(0, pos - w * v2.fpp * 0.05) }));
        }
        const c = cue.current;
        const el = cueRef.current;
        if (el) {
          let txt = "";
          if (c) {
            const t = e.ctx.currentTime - (e.ctx.outputLatency || 0) - e.ctx.baseLatency;
            const k = c.clicks.filter((x) => x <= t).length;
            const last = c.clicks.length ? c.clicks[c.clicks.length - 1]! : -Infinity;
            const beat = c.clicks.length > 1 ? last - c.clicks[c.clicks.length - 2]! : 0.5;
            const recShown = Math.max(c.recAt, last + Math.min(0.6, beat * 0.9));
            if (c.note !== null && t < (c.clicks[0] ?? c.recAt) - 0.15 && t >= c.note - 0.05)
              txt = `🎵 ${c.noteName}`;
            else if (k > 0 && t < recShown) txt = String(k);
            else if (t >= recShown && t < recShown + 0.8) txt = "● REC";
          }
          if (el.textContent !== txt) {
            el.textContent = txt;
            el.style.display = txt ? "" : "none";
            el.classList.toggle("rec", txt === "● REC");
          }
        }
      }
      raf = requestAnimationFrame(loopFn);
    };
    loopFn();
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rate]);

  // ---------- track updates ----------
  const updateTrack = (id: string, fn: (t: Track) => Track) =>
    setFull((f) => (f ? { ...f, tracks: f.tracks.map((t) => (t.id === id ? fn(t) : t)) } : f));
  const saveComp = (t: Track, comp: Comp, delay = 400) => {
    const c = { ...comp, segments: normalize(comp.segments) };
    updateTrack(t.id, (x) => ({ ...x, comp: c, updatedAt: Date.now() }));
    clearTimeout(patchTimers.current.get(t.id));
    patchTimers.current.set(
      t.id,
      window.setTimeout(() => {
        api
          .patchTrack(t.id, { comp: c })
          .catch((x: Error) => setErr(`Comp non enregistré : ${x.message}`));
      }, delay),
    );
  };

  // ---------- transport ----------
  const markersSorted = useMemo(
    () => [...(full?.project.meta.markers ?? [])].sort((a, b) => a.frame - b.frame),
    [full],
  );
  const sectionAt = (f: number): Sel => {
    let a = 0;
    let b = frames;
    for (const m of markersSorted) {
      if (m.frame <= f) a = m.frame;
      else {
        b = m.frame;
        break;
      }
    }
    return { a, b };
  };
  const play = async () => {
    const e = engine.current;
    if (!e || rec !== "idle") return;
    await e.resume();
    if (e.playing) {
      e.stop();
      setPlaying(false);
      return;
    }
    const pos = e.position();
    e.loop = loop && sel ? { a: sel.a, b: sel.b } : null;
    const from = e.loop && (pos < sel!.a || pos >= sel!.b) ? sel!.a : pos >= frames ? 0 : pos;
    playFrom.current = from;
    e.play(from, { end: frames });
    setPlaying(true);
  };
  /** Stop: back to where playback started (or to the start of the selection / the song). */
  /**
   * Brings `f` into view: "left" puts it near the left edge (going back to the start, to a marker),
   * "reveal" scrolls only if it is off screen.
   */
  const show = (f: number, how: "left" | "reveal") =>
    setView((v) => {
      const span = canvasW() * v.fpp;
      if (how === "reveal" && f >= v.start && f <= v.start + span * 0.95) return v;
      const start = Math.max(0, Math.min(f - span * 0.05, frames * 1.02 - span));
      return start === v.start ? v : { ...v, start: Math.max(0, start) };
    });
  /** Stop: back to where playback started (or to the start of the selection / the song). */
  const stop = () => {
    const e = engine.current;
    if (!e) return;
    if (rec === "rec") return void stopRec();
    const to = e.playing ? playFrom.current : sel ? sel.a : 0;
    if (e.playing) {
      e.stop();
      setPlaying(false);
    }
    e.seek(to);
    show(to, "left");
  };
  const seek = (f: number, how: "left" | "reveal" | null = null) => {
    if (rec !== "idle") return;
    const to = Math.max(0, Math.min(frames, f));
    engine.current?.seek(to);
    if (how) show(to, how);
  };
  const toStart = () => seek(sel ? sel.a : 0, "left");
  const jump = (s: number) => seek((engine.current?.position() ?? 0) + s * rate, "reveal");
  const toggleLoop = () => {
    if (loop) return setLoop(false);
    if (!sel) {
      const s = sectionAt(engine.current?.position() ?? 0);
      setSel(s);
      if (engine.current?.playing) engine.current.loop = { a: s.a, b: s.b };
    } else if (engine.current?.playing) engine.current.loop = { a: sel.a, b: sel.b };
    setLoop(true);
  };
  useEffect(() => {
    const e = engine.current;
    if (e && !loop) e.loop = null;
  }, [loop]);

  const firstNote = (piste: string, punch: number): number | null => {
    const notes = pistes.find((p) => p.id === piste)?.notes ?? [];
    const n = notes.find(([f]) => f >= punch - 0.05 * rate);
    return n ? n[1] : null;
  };

  const startRec = async () => {
    const e = engine.current;
    if (!e || !full || rec !== "idle") return;
    const track = myTracks.find((t) => t.id === armed);
    if (!track) {
      setStatus(
        myTracks.length
          ? "Choisis la piste à enregistrer (bouton ● de la piste)"
          : "Ajoute d'abord ta voix (« + Ma voix »)",
      );
      if (!myTracks.length) setModal({ kind: "add" });
      return;
    }
    setErr("");
    setWarn("");
    setClipLive(false);
    setGateLive(false);
    await e.resume();
    if (!e.micReady) {
      try {
        await e.openMic(prefs.micId || undefined, prefs.micLabel || undefined);
        if (e.micRecovered) toast(`🎙 Micro retrouvé : ${e.micLabel}`);
        if (e.micRecovered || (prefs.micId && !e.micFellBack && !prefs.micLabel))
          setPrefs({ micId: e.micDeviceId, micLabel: e.micLabel });
      } catch (x) {
        setErr(`Micro indisponible : ${(x as Error).message || (x as Error).name}`);
        return;
      }
    }
    const prof = loadLatency(e.micLabel);
    const lat = (prof ? prof.ms : e.estimatedRoundTripMs()) + loadAdjust(e.micLabel);
    setStatus(
      [
        e.micFellBack
          ? `Micro « ${prefs.micLabel || "choisi"} » non détecté : micro par défaut (🎙 Micro pour l'oublier)`
          : "",
        prof ? "" : "Latence pas mesurée : estimation du navigateur (🎙 Micro pour la mesurer)",
      ]
        .filter(Boolean)
        .join(" · "),
    );
    const pos = Math.round(e.position());
    const punch = sel ? { ...sel } : { a: pos >= frames ? 0 : pos, b: frames };
    const meta = full.project.meta;
    let pre = Math.round(prefs.prerollS * rate);
    const clicks = prefs.countIn ? countIn(meta, punch.a, rate) : [];
    if (clicks.length) pre = Math.max(pre, punch.a - clicks[0]!.frame + Math.round(0.3 * rate));
    const midi = prefs.noteCue ? firstNote(track.piste, punch.a) : null;
    e.stop();
    e.loop = null;
    recState.current = { track, punch, lat };
    setRec("rec");
    const now = e.ctx.currentTime;
    const noteAt = now + 0.1;
    const from = punch.a - pre;
    const at = e.play(from, {
      at: midi !== null ? noteAt + 1.7 : now + 0.08,
      end: Math.min(frames, punch.b + Math.round(0.6 * rate)),
      clicks,
    });
    if (midi !== null) e.playNote(midi, noteAt, 1.3);
    e.startCapture(at);
    cue.current = {
      note: midi !== null ? noteAt : null,
      noteName: midi !== null ? noteName(midi) : "",
      clicks: clicks.filter((c) => c.frame >= from).map((c) => at + (c.frame - from) / rate),
      recAt: at + (punch.a - from) / rate,
    };
    e.onEnded = () => void stopRec();
    setPlaying(true);
  };

  const stopRec = async () => {
    const st = recState.current;
    const e = engine.current;
    if (!st || !e) return;
    recState.current = null;
    cue.current = null;
    const r = await e.stopCapture();
    e.stop();
    e.onEnded = () => setPlaying(false);
    setPlaying(false);
    setRec("saving");
    const latF = Math.round((st.lat / 1000) * rate);
    const startFrame = r.startFrame - latF;
    const data = r.data;
    const a = Math.max(st.punch.a, startFrame, 0);
    const b = Math.min(st.punch.b, startFrame + data.length, frames);
    console.debug("poprecord rec", {
      punch: st.punch,
      startFrame,
      len: data.length,
      lat: st.lat,
      a,
      b,
    });
    if (b - a < rate * 0.3) {
      setStatus("Prise trop courte, ignorée");
      setRec("idle");
      return;
    }
    const lv = analyze(data, a - startFrame, b - startFrame);
    const v = verdict(lv);
    const g = gating(data, rate);
    setWarn(
      gated(g)
        ? `⚠ ${GATE_TEXT} (${Math.round(g.zeroMs)} ms quasi muets, ${g.cuts} micro-coupure${g.cuts > 1 ? "s" : ""})`
        : v.kind === "ok"
          ? ""
          : `⚠ ${v.text}`,
    );
    const capture = JSON.stringify({
      ...JSON.parse(e.captureInfo()),
      zeroMs: Math.round(g.zeroMs),
      cuts: g.cuts,
    });
    const send = async () => {
      const wav = encodeWav24(data, rate);
      const { take } = await api.addTake(
        st.track.id,
        wav,
        { startFrame, latencyMs: st.lat, source: "rec", capture },
        (f) => setStatus(`Envoi de la prise… ${Math.round(f * 100)} %`),
      );
      const pk = Peaks.of(data);
      takes.current.set(take.id, { id: take.id, startFrame, data, peaks: pk, level: pk.level() });
      const cur = fullRef.current?.tracks.find((t) => t.id === st.track.id) ?? st.track;
      updateTrack(st.track.id, (t) => ({ ...t, takes: [...(t.takes ?? []), take] }));
      saveComp(
        { ...cur, takes: [...(cur.takes ?? []), take] },
        setRange(cur.comp, take.id, a, b),
        0,
      );
      setOpen((o) => ({ ...o, [st.track.id]: true }));
      setStatus(`Prise ${take.n} enregistrée (${fmtTime(a, rate)} → ${fmtTime(b, rate)})`);
      setPending(null);
    };
    try {
      await send();
    } catch (x) {
      setErr(
        `Envoi impossible : ${(x as Error).message}. La prise est gardée ici : « Réessayer l'envoi ».`,
      );
      setPending({ retry: send });
    }
    setRec("idle");
  };
  const fullRef = useRef(full);
  fullRef.current = full;

  // ---------- keyboard ----------
  useEffect(() => {
    const k = (ev: KeyboardEvent) => {
      if ((ev.target as HTMLElement).closest("input, select, textarea") || modal || menu) return;
      if (ev.code === "Space") {
        ev.preventDefault();
        if (rec === "rec") void stopRec();
        else void play();
      } else if (ev.key === "Enter" || ev.key === "0") {
        ev.preventDefault();
        stop();
      } else if (ev.key === "r" || ev.key === "R") {
        if (rec === "rec") void stopRec();
        else void startRec();
      } else if (ev.key === "l" || ev.key === "L") toggleLoop();
      else if (ev.key === "ArrowLeft") jump(ev.shiftKey ? -1 : -5);
      else if (ev.key === "ArrowRight") jump(ev.shiftKey ? 1 : 5);
      else if (ev.key === "Escape") {
        setSel(null);
        setLoop(false);
      } else if (ev.key === "Home") toStart();
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  });

  // ---------- actions on my tracks ----------
  /** Moves a take to `sf` (project frames). Comp segments that used the whole take follow it. */
  const moveTake = async (t: Track, k: Take, sf: number) => {
    const a = takes.current.get(k.id);
    const len = a?.data.length ?? k.frames;
    const old = { a: Math.max(0, k.startFrame), b: Math.min(frames, k.startFrame + len) };
    const tol = 0.05 * rate;
    const cur = full?.tracks.find((x) => x.id === t.id) ?? t;
    let comp = cur.comp;
    const whole = comp.segments.filter(
      (s) => s.take === k.id && s.start <= old.a + tol && s.end >= old.b - tol,
    );
    if (whole.length)
      comp = setRange(
        { ...comp, segments: comp.segments.filter((s) => !whole.includes(s)) },
        k.id,
        Math.max(0, sf),
        Math.min(frames, sf + len),
      );
    if (a) a.startFrame = sf;
    updateTrack(t.id, (x) => ({
      ...x,
      takes: x.takes?.map((y) => (y.id === k.id ? { ...y, startFrame: sf } : y)) ?? null,
    }));
    if (whole.length) saveComp(cur, comp, 0);
    try {
      await api.patchTake(k.id, { startFrame: sf });
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  /** What a take of this track should line up with: the comp of its other takes, else the voice's notes. */
  const alignRef = async (
    t: Track,
    without?: string,
  ): Promise<{ data: Float32Array; by: "level" | "onsets" } | null> => {
    const e = engine.current;
    if (!e) return null;
    const segs = t.comp.segments.filter((s) => s.take !== without);
    if (segs.length && segs.every((s) => takes.current.has(s.take))) {
      const m = new Map<string, TakeAudio>();
      for (const k of t.takes ?? []) {
        const a = takes.current.get(k.id);
        if (a && k.id !== without) m.set(k.id, { ...a, startFrame: k.startFrame });
      }
      return { data: renderComp({ ...t.comp, segments: segs }, m, frames, rate), by: "level" };
    }
    const gid = pistes.find((p) => p.id === t.piste)?.guide;
    const r = full?.refs.find((x) => x.id === gid);
    if (!r) return null;
    let b = media.current.get(r.url)?.buffer ?? null;
    if (!b) b = await loadAudio(e.ctx, r.url);
    const out = new Float32Array(frames);
    const d = b.getChannelData(0);
    for (let i = 0; i < d.length && r.startFrame + i < frames; i++)
      if (r.startFrame + i >= 0) out[r.startFrame + i] = d[i]!;
    // notes played by a synth: match the attacks, not the loudness (held notes vs sung notes)
    return { data: out, by: "onsets" };
  };
  const barFrames = () => {
    if (!full) return 2 * rate;
    const bs = barStarts(full.project.meta, frames, rate);
    if (bs.length < 2) return 2 * rate;
    const d = bs.slice(1).map((v, i) => v - bs[i]!);
    return d.sort((x, y) => x - y)[Math.floor(d.length / 2)]!;
  };
  /** Fine alignment around where the take is now (half a bar either way at most). */
  const autoAlign = async (t: Track, k: Take) => {
    const a = takes.current.get(k.id);
    if (!a) return setStatus("Prise pas encore chargée, réessaie dans un instant.");
    setStatus("Calage…");
    try {
      const ref = await alignRef(t, k.id);
      if (!ref)
        return setStatus("Rien pour caler : ni autre prise retenue, ni notes pour cette voix.");
      const maxS = Math.min(2, Math.max(0.25, (0.5 * barFrames()) / rate));
      const r = alignNear(ref.data, a.data, k.startFrame, rate, maxS, ref.by);
      if (r.score < (ref.by === "onsets" ? 0.03 : 0.15))
        return setStatus("Calage impossible ici : rapproche la prise de sa place, puis réessaie.");
      const d = r.startFrame - k.startFrame;
      if (Math.abs(d) < rate * 0.001) return setStatus("Prise déjà calée.");
      await moveTake(t, k, r.startFrame);
      setStatus(`Prise ${k.n} calée : ${d > 0 ? "+" : ""}${Math.round((d / rate) * 1000)} ms.`);
    } catch (x) {
      setErr(`Calage impossible : ${(x as Error).message}`);
    }
  };
  const nudge = async (t: Track, k: Take, ms: number) => {
    const d = Math.round((ms / 1000) * rate);
    const sf = k.startFrame + d;
    const a = takes.current.get(k.id);
    if (a) a.startFrame = sf;
    updateTrack(t.id, (x) => ({
      ...x,
      takes: x.takes?.map((y) => (y.id === k.id ? { ...y, startFrame: sf } : y)) ?? null,
    }));
    try {
      await api.patchTake(k.id, { startFrame: sf });
    } catch (x) {
      setErr((x as Error).message);
    }
  };
  const removeTake = (t: Track, k: Take) =>
    setModal({
      kind: "confirm",
      title: `Supprimer la prise ${k.n} ?`,
      text: "Elle disparaît de ta piste (et du comp).",
      ok: async () => {
        await api.deleteTake(k.id);
        const comp = { ...t.comp, segments: t.comp.segments.filter((s) => s.take !== k.id) };
        updateTrack(t.id, (x) => ({ ...x, takes: x.takes?.filter((y) => y.id !== k.id) ?? null }));
        saveComp({ ...t, takes: t.takes?.filter((y) => y.id !== k.id) ?? null }, comp, 0);
      },
    });
  /**
   * A file as a new take of `t` (the other takes stay as they are). With `from`, it is a corrected
   * bounce of that take (Flex Pitch in Logic...): placed where that take is (file starting at the
   * song's start, as the "calée" download, or at the take's own start, as the raw one) and used
   * wherever `from` was used in the comp. Without, it is aligned on the comp and used everywhere.
   */
  const importTake = async (t: Track, file: File, from?: Take) => {
    const e = engine.current;
    if (!e) return;
    setErr("");
    setWarn("");
    try {
      setStatus(`Lecture de ${file.name}…`);
      const b = await decodeAudioFile(e.ctx, file);
      let data = toMono(b);
      let startFrame = 0;
      let note = "posé au début du morceau";
      let placed = false;
      if (from) {
        let src = takes.current.get(from.id)?.data;
        if (!src) src = toMono(await loadAudio(e.ctx, from.url));
        const ref = new Float32Array(frames);
        for (let i = 0; i < src.length; i++) {
          const f = from.startFrame + i;
          if (f >= 0 && f < frames) ref[f] = src[i]!;
        }
        // the file starts at the song's start, or at the take's start
        const tries = [...new Set([0, from.startFrame])].map((g) =>
          alignNear(ref, data, g, rate, 0.5, "level"),
        );
        const best = tries.sort((x, y) => y.score - x.score)[0]!;
        if (best.score > 0.3) {
          startFrame = best.startFrame;
          placed = true;
          note = `à la place de la prise ${from.n}`;
        }
      }
      if (!placed) {
        const cd = t.comp.segments.length ? compOf(t)?.data : null;
        const c = cd ? { data: cd, by: "level" as const } : await alignRef(t);
        if (c) {
          const al = alignTo(c.data, data, rate, 20, c.by);
          if (al.conf > 1.15 && al.score > (c.by === "onsets" ? 0.05 : 0.3)) {
            startFrame = al.startFrame;
            note =
              Math.abs(startFrame) < rate * 0.002
                ? "déjà calé"
                : `recalé de ${((startFrame / rate) * 1000).toFixed(0)} ms`;
          } else
            note = "posé au début du morceau (calage automatique incertain : vérifie à l'oreille)";
        }
      }
      // drop the silence around the sound (a bounce from the start of the song), keeping 50 ms
      {
        const x = soundExtent(data);
        const m = Math.round(rate * 0.05);
        const a = Math.max(0, x.a - m, -startFrame);
        const z = Math.min(data.length, x.z + m, frames - startFrame);
        if (z > a && (a > 0 || z < data.length)) {
          data = data.slice(a, z);
          startFrame += a;
        }
      }
      const lv = analyze(data);
      const v = verdict(lv);
      if (v.kind === "clip")
        setWarn(`⚠ Le fichier importé sature (${lv.clips} endroit${lv.clips > 1 ? "s" : ""}).`);
      const base = file.name.replace(/\.[^.]+$/, "");
      const { take } = await api.addTake(
        t.id,
        encodeWav24(data, rate),
        {
          startFrame,
          source: "import",
          label: (from ? `prise ${from.n} corrigée` : base).slice(0, 60),
          ...(from ? { from: from.id } : {}),
        },
        (f) => setStatus(`Envoi de ${file.name}… ${Math.round(f * 100)} %`),
      );
      takes.current.set(take.id, {
        id: take.id,
        startFrame,
        data,
        peaks: Peaks.of(data),
        level: lv,
      });
      const nt = { ...t, takes: [...(t.takes ?? []), take] };
      updateTrack(t.id, (x) => ({ ...x, takes: [...(x.takes ?? []), take] }));
      setOpen((o) => ({ ...o, [t.id]: true }));
      const whose = t.mine ? "" : ` pour ${t.singer.name}`;
      if (from) {
        // the new take wherever the corrected one was used, within its own extent
        const end = startFrame + data.length;
        const segs = t.comp.segments.flatMap((x) => {
          if (x.take !== from.id) return [x];
          const a = Math.max(x.start, startFrame),
            z = Math.min(x.end, end);
          return z > a ? [{ ...x, take: take.id, start: a, end: z }] : [x];
        });
        const changed = segs.some((x) => x.take === take.id);
        if (changed) saveComp(nt, { ...t.comp, segments: segs }, 0);
        setStatus(
          `Prise ${take.n} importée${whose} (${note}). ` +
            (changed
              ? `Elle remplace la prise ${from.n} partout où celle-ci était utilisée ; la prise ${from.n} est gardée.`
              : `La prise ${from.n} n'était pas utilisée dans le montage : choisis la nouvelle par passage (clic droit).`),
        );
        return;
      }
      const segs = t.comp.segments;
      const a = segs.length ? Math.min(...segs.map((s) => s.start)) : Math.max(0, startFrame);
      const z = segs.length
        ? Math.max(...segs.map((s) => s.end))
        : Math.min(frames, startFrame + data.length);
      saveComp(nt, setRange(t.comp, take.id, a, z), 0);
      setStatus(
        `Prise ${take.n} importée${whose} : ${note}. Elle est maintenant utilisée partout dans le comp.`,
      );
    } catch (x) {
      setErr(`Import impossible : ${(x as Error).message}`);
    }
  };
  const validate = async (t: Track, note: string) => {
    // the comp as shown (a pending comp save goes with it); the server renders it from the takes
    clearTimeout(patchTimers.current.get(t.id));
    const comp = full?.tracks.find((x) => x.id === t.id)?.comp ?? t.comp;
    setStatus("Validation…");
    const { track } = await api.validateComp(t.id, comp, note);
    updateTrack(t.id, (x) => ({ ...x, versions: track.versions }));
    setStatus(
      `Version ${track.versions[track.versions.length - 1]?.n} validée : les autres la voient (en muet par défaut).`,
    );
  };

  /** Copies [a, b) of the track's comp (as heard, fades included) to `dest`, as a new take "copie" used there.
   * The take keeps the whole phrase around the selection (phraseBounds); only [dest, dest + b - a) is
   * used in the comp, so the cut can still be widened later, here or in Logic. */
  const duplicate = async (t: Track, a: number, b: number, dest: number) => {
    const c = compOf(t);
    if (!c) return;
    const end = Math.min(frames, dest + (b - a));
    if (end - dest < rate * 0.05) return;
    const ph = phraseBounds(c.data, a, a + (end - dest), rate);
    const a0 = Math.max(ph.a, a - dest); // the take may not start before the song
    const b1 = Math.min(ph.b, a0 + (frames - (dest - (a - a0)))); // nor end after it
    const at = dest - (a - a0);
    const data = c.data.slice(a0, b1);
    setErr("");
    try {
      const { take } = await api.addTake(
        t.id,
        encodeWav24(data, rate),
        { startFrame: at, latencyMs: 0, source: "copy", label: `copie de ${fmtTime(a, rate)}` },
        (f) => setStatus(`Envoi de la copie… ${Math.round(f * 100)} %`),
      );
      const pk = Peaks.of(data);
      takes.current.set(take.id, {
        id: take.id,
        startFrame: at,
        data,
        peaks: pk,
        level: pk.level(),
      });
      const cur = fullRef.current?.tracks.find((x) => x.id === t.id) ?? t;
      updateTrack(t.id, (x) => ({ ...x, takes: [...(x.takes ?? []), take] }));
      saveComp(
        { ...cur, takes: [...(cur.takes ?? []), take] },
        setRange(cur.comp, take.id, dest, end),
        0,
      );
      setSel({ a: dest, b: end });
      seek(dest, "reveal");
      setStatus(
        `Passage ${fmtTime(a, rate)} → ${fmtTime(b, rate)} dupliqué à ${fmtTime(dest, rate)} (prise ${take.n} « copie »). Sélection posée sur la copie : écoute-la. La prise garde la phrase entière autour (${fmtTime(a0, rate)} → ${fmtTime(b1, rate)}) : tu peux élargir la coupe.`,
      );
    } catch (x) {
      setErr(`Duplication impossible : ${(x as Error).message}`);
    }
  };

  if (err && !full)
    return (
      <div className="screen">
        <div className="card error">{err}</div>
      </div>
    );
  if (!full) return <div className="screen">Chargement…</div>;

  const meta = full.project.meta;
  setBonus(meta.bonusFrom);
  const takeN = (t: Track) => new Map((t.takes ?? []).map((k) => [k.id, k.n]));
  const anySolo = lanes.some((l) => mixOf(l).solo);

  // ---------- menus (right-click, long press, "⋯") ----------
  const pid = full.project.id;
  const secOf = (f: number) =>
    markersSorted
      .filter((m) => m.frame <= f)
      .pop()
      ?.label.split(" · ")[0] ?? "";
  const secName = (f: number) => (secOf(f) ? `la section « ${secOf(f)} »` : "ce passage");
  const voiceOf = (t: Track) => `${pisteName(t.piste)}${t.label ? ` · ${t.label}` : ""}`;
  const openMenu = (e: { clientX: number; clientY: number }, items: MenuItem[]) =>
    setMenu({ x: e.clientX, y: e.clientY, items });
  const stemsItem: MenuItem = {
    label: "Tout télécharger (zip)",
    hint: "guides, voix validées, mix",
    href: `/api/projects/${pid}/stems`,
    download: true,
  };
  /** this take in [s.a, s.b) of the comp, within the take's own extent */
  const takeFor = (t: Track, k: Take, s: Sel) => {
    const a = Math.max(0, s.a, k.startFrame);
    const b = Math.min(
      frames,
      s.b,
      k.startFrame + (takes.current.get(k.id)?.data.length ?? k.frames),
    );
    if (b > a) {
      saveComp(t, dropSlivers(setRange(t.comp, k.id, a, b), Math.round(rate * 0.01)), 0);
      setStatus(`Prise ${k.n} prise de ${fmtTime(a, rate)} à ${fmtTime(b, rate)}`);
    }
  };
  /** this take in [s.a, s.b) and nothing else on the track (the take itself stays whole) */
  const onlyTake = (t: Track, k: Take, s: Sel) => {
    const a = Math.max(0, Math.min(s.a, s.b), k.startFrame);
    const b = Math.min(
      frames,
      Math.max(s.a, s.b),
      k.startFrame + (takes.current.get(k.id)?.data.length ?? k.frames),
    );
    if (b <= a) return setStatus(`La prise ${k.n} ne couvre pas la sélection`);
    saveComp(t, { ...t.comp, segments: [{ take: k.id, start: a, end: b }] }, 0);
    setStatus(`Seulement la prise ${k.n}, de ${fmtTime(a, rate)} à ${fmtTime(b, rate)}`);
  };
  /** silence outside [s.a, s.b), the comp inside unchanged */
  const keepOnly = (t: Track, s: Sel) => {
    const a = Math.min(s.a, s.b),
      b = Math.max(s.a, s.b);
    saveComp(t, clearRange(clearRange(t.comp, 0, a), b, Math.max(frames, b)), 0);
  };
  const downloadComp = (t: Track) => {
    const c = compOf(t);
    if (!c)
      return setStatus(
        t.mine
          ? "Ton montage n'est pas encore chargé : réessaie dans un instant."
          : `Le montage de ${t.singer.name} n'est pas encore chargé : écoute sa piste (enlève le muet) puis réessaie.`,
      );
    const url = URL.createObjectURL(encodeWav24(c.data, rate));
    const a = document.createElement("a");
    a.href = url;
    a.download = `${full.project.title} - ${voiceOf(t)} - ${t.singer.name} - montage.wav`.replace(
      /[\\/:*?"<>|]/g,
      "_",
    );
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };
  /** my mix as I hear it (stereo WAV, from the song's start): rendered offline by the same engine */
  const downloadMyMix = async () => {
    const e = engine.current;
    if (!e) return;
    const anySolo = lanes.some((x) => mixOf(x).solo);
    const missing = lanes.filter((l) => audible(l, anySolo) && !laneAudio(l).buffer);
    if (missing.length)
      return setStatus(
        `Pas encore chargé : ${missing.length} piste(s) que tu écoutes. Attends la fin du chargement puis réessaie.`,
      );
    setStatus("Calcul de ton mix…");
    try {
      const b = await e.renderMix(frames, masterFx);
      const url = URL.createObjectURL(encodeWav24Stereo(b));
      const a = document.createElement("a");
      a.href = url;
      a.download =
        `${full.project.title} - mon mix${me.singer ? ` (${me.singer.name})` : ""}.wav`.replace(
          /[\\/:*?"<>|]/g,
          "_",
        );
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      setStatus("Ton mix est téléchargé (WAV stéréo, depuis le début du morceau).");
    } catch (x) {
      setErr(`Mix impossible : ${(x as Error).message}`);
    }
  };
  const pickImport = (t: Track, from?: Take) => {
    importFor.current = { track: t, from };
    fileRef.current?.click();
  };
  const revokeLast = (t: Track) => {
    const last = t.versions[t.versions.length - 1];
    if (!last) return;
    setModal({
      kind: "confirm",
      title: "Retirer la validation ?",
      text: `La version ${last.n} ne sera plus proposée aux autres ni au mix.`,
      ok: async () => {
        const r = await api.revokeVersion(last.id);
        updateTrack(t.id, (x) => ({ ...x, versions: r.track.versions }));
      },
    });
  };
  const askDeleteTrack = (t: Track) =>
    setModal({
      kind: "confirm",
      title: `Supprimer « ${voiceOf(t)} » ?`,
      text: "La piste, ses prises et ses validations disparaissent pour tout le monde.",
      ok: async () => {
        await api.deleteTrack(t.id);
        if (armed === t.id) setArmed(null);
        await reload();
      },
    });
  /** where the playhead goes, sections, loop */
  const placeItems = (f: number): MenuItem[] => {
    const s = sectionAt(f);
    return [
      { title: `${fmtTime(f, rate)}${secOf(f) ? ` · ${secOf(f)}` : ""}` },
      { label: "Placer la tête de lecture ici", onClick: () => seek(f) },
      {
        label: `Sélectionner ${secName(f)}`,
        onClick: () => setSel(s),
      },
      {
        label: `Boucler sur ${secName(f)}`,
        onClick: () => {
          setSel(s);
          setLoop(true);
          if (engine.current?.playing) engine.current.loop = { a: s.a, b: s.b };
        },
      },
      ...(sel
        ? [
            {
              label: "Annuler la sélection",
              hint: "Échap",
              onClick: () => {
                setSel(null);
                setLoop(false);
              },
            },
          ]
        : []),
    ];
  };
  const mixItems = (l: LaneDef): MenuItem[] => {
    const m = mixOf(l);
    return [
      { label: "Muet", checked: m.muted, onClick: () => setLaneMix(l, { muted: !m.muted }) },
      { label: "Solo", checked: m.solo, onClick: () => setLaneMix(l, { solo: !m.solo }) },
    ];
  };
  /** a track: per-section take choice, downloads, the track's own actions */
  const trackItems = (l: LaneDef & { kind: "track" }, f: number | null): MenuItem[] => {
    const t = l.track;
    const last = t.versions[t.versions.length - 1];
    const items: MenuItem[] = [{ title: `${t.singer.name} · ${voiceOf(t)}` }];
    if (t.mine)
      items.push({
        label: "Enregistrer sur cette piste",
        checked: armed === t.id,
        onClick: () => setArmed(t.id),
      });
    else items.push(...mixItems(l));
    if (l.editable && l.live && t.takes?.length && f !== null) {
      const s = sectionAt(f);
      const used = new Set(
        t.comp.segments.filter((x) => x.start < s.b && x.end > s.a).map((x) => x.take),
      );
      items.push({ sep: true }, { title: `${secOf(f) || "Ce passage"} : quelle prise ?` });
      for (const k of [...t.takes].sort((x, y) => y.n - x.n)) {
        if (k.startFrame >= s.b || k.startFrame + k.frames <= s.a) continue;
        const whole = k.startFrame <= s.a && k.startFrame + k.frames >= s.b;
        items.push({
          label: `Prise ${k.n}${k.label ? ` · ${k.label}` : ""}`,
          checked: used.size === 1 && used.has(k.id),
          hint: !whole
            ? "couvre une partie"
            : used.has(k.id) && used.size > 1
              ? "en partie"
              : undefined,
          onClick: () => takeFor(t, k, s),
        });
      }
      items.push({
        label: `Silence sur ${secName(f)}`,
        onClick: () => saveComp(t, clearRange(t.comp, s.a, s.b), 0),
      });
    }
    if (l.editable && l.live && sel && t.comp.segments.length) {
      items.push({ sep: true });
      if (t.comp.segments.some((x) => x.start < sel.b && x.end > sel.a))
        items.push({
          label: "Dupliquer la sélection…",
          disabled: rec !== "idle",
          onClick: () => setModal({ kind: "dup", track: t, a: sel.a, b: sel.b }),
        });
      items.push(
        {
          label: "Silence sur la sélection",
          onClick: () => saveComp(t, clearRange(t.comp, sel.a, sel.b), 0),
        },
        {
          label: "Garder seulement la sélection",
          hint: "silence partout ailleurs",
          onClick: () => keepOnly(t, sel),
        },
      );
    }
    items.push({ sep: true });
    if (last)
      items.push({
        label: `Télécharger la version validée v${last.n}`,
        href: `${last.url}?download=1`,
        download: true,
      });
    if (t.mine) {
      items.push(
        {
          label: "Télécharger mon montage",
          hint: "ce qu'on entend, WAV",
          disabled: !t.comp.segments.length,
          onClick: () => downloadComp(t),
        },
        {
          label: "Projet Logic Pro",
          hint: "guides, montage, prises, notes",
          href: `/api/tracks/${t.id}/export?format=logic`,
          download: true,
          disabled: !t.takes?.length,
        },
        {
          label: "Exporter prises + guides",
          hint: "zip de WAV",
          href: `/api/tracks/${t.id}/export`,
          download: true,
        },
        { sep: true },
        {
          label: open[t.id] ? "Cacher les prises" : "Afficher les prises",
          onClick: () => setOpen({ ...open, [t.id]: !open[t.id] }),
        },
        { label: "Importer une prise…", hint: "fichier audio", onClick: () => pickImport(t) },
        {
          label: "Valider…",
          disabled: !t.comp.segments.length || rec !== "idle",
          onClick: () => setModal({ kind: "validate", track: t }),
        },
      );
      if (last) items.push({ label: "Retirer la validation", onClick: () => revokeLast(t) });
      items.push({ label: "Supprimer la piste…", danger: true, onClick: () => askDeleteTrack(t) });
    } else if (l.live && t.takes) {
      // an admin: someone else's work in progress
      items.push(
        {
          label: `Télécharger le montage de ${t.singer.name}`,
          hint: "ce qu'on entend, WAV",
          disabled: !t.comp.segments.length,
          onClick: () => downloadComp(t),
        },
        {
          label: "Projet Logic Pro",
          hint: "guides, montage, prises, notes",
          href: `/api/tracks/${t.id}/export?format=logic`,
          download: true,
          disabled: !t.takes.length,
        },
        {
          label: "Exporter ses prises + guides",
          hint: "zip de WAV",
          href: `/api/tracks/${t.id}/export`,
          download: true,
          disabled: !t.takes.length,
        },
      );
      items.push({ sep: true });
      if (t.takes.length)
        items.push({
          label: open[t.id] ? "Cacher les prises" : `Afficher ses ${t.takes.length} prise(s)`,
          onClick: () => setOpen({ ...open, [t.id]: !open[t.id] }),
        });
      items.push(
        {
          label: `Importer une prise pour ${t.singer.name}…`,
          hint: "nouvelle prise, les siennes restent",
          onClick: () => pickImport(t),
        },
        {
          label: `Valider pour ${t.singer.name}…`,
          hint: "son montage actuel",
          disabled: !t.comp.segments.length || rec !== "idle",
          onClick: () => setModal({ kind: "validate", track: t }),
        },
      );
    }
    return items;
  };
  const takeItems = (l: LaneDef & { kind: "track" }, k: Take, f: number | null): MenuItem[] => {
    const t = l.track;
    const items: MenuItem[] = [{ title: `Prise ${k.n}${k.label ? ` · ${k.label}` : ""}` }];
    if (l.editable) {
      if (f !== null)
        items.push({
          label: `Prendre pour ${secName(f)}`,
          onClick: () => takeFor(t, k, sectionAt(f)),
        });
      if (sel)
        items.push(
          { label: "Prendre pour la sélection", onClick: () => takeFor(t, k, sel) },
          {
            label: "Seulement la sélection",
            hint: "silence partout ailleurs",
            onClick: () => onlyTake(t, k, sel),
          },
        );
      items.push(
        { label: "Prendre sur toute sa durée", onClick: () => takeFor(t, k, { a: 0, b: frames }) },
        { sep: true },
        {
          label: "Caler automatiquement",
          hint: "affine autour de sa place actuelle",
          onClick: () => void autoAlign(t, k),
        },
        {
          label: "Déplacer la prise…",
          hint: "en mesures, temps ou secondes",
          onClick: () => setModal({ kind: "move", track: t, take: k }),
        },
        {
          label: moving === k.id ? "Arrêter de déplacer à la souris" : "Déplacer à la souris",
          hint: "glisser la prise",
          onClick: () => setMoving(moving === k.id ? null : k.id),
        },
        { label: "Décaler de 5 ms plus tôt", onClick: () => void nudge(t, k, -5) },
        { label: "Décaler de 5 ms plus tard", onClick: () => void nudge(t, k, 5) },
      );
    }
    items.push(
      { sep: true },
      {
        label: `Télécharger la prise ${k.n}`,
        hint: "WAV calé au début du morceau (Logic)",
        href: `${k.url}?aligned=1&download=1`,
        download: true,
      },
      {
        label: `Télécharger la prise ${k.n} brute`,
        hint: "WAV, sans le silence avant",
        href: `${k.url}?download=1`,
        download: true,
      },
    );
    if (l.editable)
      items.push({
        label: `Réimporter la prise ${k.n} corrigée…`,
        hint: "p. ex. après Flex Pitch ; nouvelle prise",
        onClick: () => pickImport(t, k),
      });
    if (l.editable)
      items.push({
        label: `Supprimer la prise ${k.n}…`,
        danger: true,
        onClick: () => removeTake(t, k),
      });
    return items;
  };
  const laneMenu = (
    l: LaneDef,
    e: { clientX: number; clientY: number },
    f: number | null,
    k?: Take,
  ) => {
    const items: MenuItem[] = [];
    if (l.kind === "ref")
      items.push(
        { title: l.ref.name },
        ...mixItems(l),
        { sep: true },
        { label: `Télécharger « ${l.ref.name} »`, href: `${l.ref.url}?download=1`, download: true },
        stemsItem,
      );
    else if (l.kind === "mix")
      items.push(
        { title: `Mix principal v${l.mix.n}` },
        ...mixItems(l),
        { sep: true },
        {
          label: `Télécharger le mix v${l.mix.n}`,
          href: `${l.mix.url}?download=1`,
          download: true,
        },
      );
    else items.push(...(k ? takeItems(l, k, f) : trackItems(l, f)));
    if (f !== null) items.push({ sep: true }, ...placeItems(f));
    openMenu(e, items);
  };
  const headMenu = (l: LaneDef, k?: Take) => (e: ReactMouseEvent) => {
    if ((e.target as HTMLElement).closest("input, select")) return;
    e.preventDefault();
    laneMenu(l, e, null, k);
  };

  const mixCtl = (l: LaneDef, trim: number | null) => {
    const m = mixOf(l);
    const fxOn = !!m.fx?.on;
    return (
      <div className="lane-ctl">
        <button
          className={`tog ${m.muted ? "on mute" : ""}`}
          title="Muet"
          onClick={() => setLaneMix(l, { muted: !m.muted })}
        >
          M
        </button>
        <button
          className={`tog ${m.solo ? "on solo" : ""}`}
          title="Solo"
          onClick={() => setLaneMix(l, { solo: !m.solo })}
        >
          S
        </button>
        <input
          type="range"
          min={-30}
          max={6}
          step={0.5}
          value={m.gainDb}
          title={`Volume ${m.gainDb > 0 ? "+" : ""}${m.gainDb} dB${trim ? ` (niveau auto ${trim > 0 ? "+" : ""}${trim.toFixed(0)} dB)` : ""} — double-clic : 0`}
          onChange={(e) => setLaneMix(l, { gainDb: Number(e.target.value) })}
          onDoubleClick={() => setLaneMix(l, { gainDb: 0 })}
        />
        <input
          type="range"
          className="pan"
          min={-1}
          max={1}
          step={0.05}
          value={m.pan}
          title={`Panoramique ${m.pan === 0 ? "centre" : m.pan < 0 ? `G ${Math.round(-m.pan * 100)}` : `D ${Math.round(m.pan * 100)}`} (double-clic : centre)`}
          onChange={(e) => setLaneMix(l, { pan: Number(e.target.value) })}
          onDoubleClick={() => setLaneMix(l, { pan: 0 })}
        />
        <button
          className={`tog fx ${fxOn && prefs.effects ? "on" : ""} ${prefs.effects ? "" : "bypassed"} ${fxOpen === l.id ? "open" : ""}`}
          title={
            prefs.effects
              ? "Effets d'écoute (EQ, compression, réverbe)"
              : "Effets coupés (bouton ✨ Effets)"
          }
          onClick={() => setFxOpen(fxOpen === l.id ? null : l.id)}
        >
          FX
        </button>
      </div>
    );
  };
  const fxRow = (l: LaneDef, trim: number | null) =>
    fxOpen === l.id && (
      <div className={`lane fx-row ${prefs.effects ? "" : "bypassed"}`}>
        {!prefs.effects && (
          <span className="bypass-note">
            Effets coupés pour tout le studio (✨ Effets) : ces réglages s'appliqueront quand tu les
            rallumeras.
          </span>
        )}
        <LaneFxPanel
          fx={mixOf(l).fx!}
          preset={presetOf(l)}
          trimDb={trim}
          onChange={(fx) => setLaneMix(l, { fx })}
        />
      </div>
    );

  const onRulerDrag = (a: number, b: number, done: boolean) => {
    const s = {
      a: Math.round(Math.max(0, Math.min(a, b))),
      b: Math.round(Math.min(frames, Math.max(a, b))),
    };
    setSel(s.b - s.a > rate * 0.05 ? s : null);
    if (done && engine.current) {
      if (!engine.current.playing) engine.current.seek(s.a);
      else if (loop) engine.current.loop = { a: s.a, b: s.b };
    }
  };
  /** the person header above a singer's tracks: fold them, mute them all, menu */
  const personLanes = (sid: string) =>
    lanes.filter(
      (x): x is LaneDef & { kind: "track" } => x.kind === "track" && x.track.singer.id === sid,
    );
  const personItems = (sid: string): MenuItem[] => {
    const ls = personLanes(sid);
    const who = ls[0]?.track;
    if (!who) return [];
    const allMuted = ls.every((x) => mixOf(x).muted);
    const people = [
      ...new Set(lanes.flatMap((x) => (x.kind === "track" ? [x.track.singer.id] : []))),
    ];
    const mineId = me.singer?.id;
    return [
      { title: who.singer.name },
      {
        label: folded[sid] ? "Déplier ses pistes" : "Replier ses pistes",
        onClick: () => setFolded({ ...folded, [sid]: !folded[sid] }),
      },
      {
        label: allMuted ? "Rallumer toutes ses pistes" : "Couper toutes ses pistes",
        onClick: () => {
          const n = { ...mixState };
          for (const x of ls) n[x.id] = { ...mixOf(x), muted: !allMuted };
          setMixState(n);
          saveJson(mixKey, n);
        },
      },
      { sep: true },
      {
        label: "Replier tout le monde sauf moi",
        onClick: () => setFolded(Object.fromEntries(people.map((p) => [p, p !== mineId]))),
      },
      { label: "Tout déplier", onClick: () => setFolded({}) },
    ];
  };
  const personRow = (t: Track) => {
    const sid = t.singer.id;
    const ls = personLanes(sid);
    const isFolded = !!folded[sid];
    const allMuted = ls.every((x) => mixOf(x).muted);
    const voices = ls.map((x) => pisteName(x.track.piste)).join(", ");
    return (
      <div
        className={`person-row ${t.mine ? "mine" : ""} ${isFolded ? "folded" : ""}`}
        style={{ ["--singer" as string]: t.singer.color }}
        onContextMenu={(e) => {
          if ((e.target as HTMLElement).closest("input, select")) return;
          e.preventDefault();
          openMenu(e, personItems(sid));
        }}
      >
        <button
          className="fold"
          title={isFolded ? "Déplier ses pistes" : "Replier ses pistes"}
          aria-expanded={!isFolded}
          onClick={() => setFolded({ ...folded, [sid]: !isFolded })}
        >
          {isFolded ? "▸" : "▾"}
        </button>
        {singerChip(t)}
        <span className="muted small">
          {t.mine ? "moi · " : ""}
          {ls.length} piste{ls.length > 1 ? "s" : ""}
          {isFolded ? ` : ${voices}` : ""}
        </span>
        <button
          className={`tog ${allMuted ? "on mute" : ""}`}
          title={allMuted ? "Rallumer toutes ses pistes" : "Couper toutes ses pistes"}
          onClick={() => {
            const n = { ...mixState };
            for (const x of ls) n[x.id] = { ...mixOf(x), muted: !allMuted };
            setMixState(n);
            saveJson(mixKey, n);
          }}
        >
          M
        </button>
      </div>
    );
  };
  /** the header above a group of references ("Disque", "Notes"): folded by default */
  const groupKey = (g: string) => `ref:${g}`;
  const groupFolded = (g: string) => folded[groupKey(g)] !== false;
  const groupRow = (g: string) => {
    const ls = lanes.filter(
      (x): x is LaneDef & { kind: "ref" } => x.kind === "ref" && refGroup.get(x.ref.id) === g,
    );
    const isFolded = groupFolded(g);
    const allMuted = ls.every((x) => mixOf(x).muted);
    const heard = ls.filter((x) => !mixOf(x).muted).length;
    const names = ls.map((x) => x.ref.name.slice(g.length + 3)).join(", ");
    const toggle = () => setFolded({ ...folded, [groupKey(g)]: !isFolded });
    const muteAll = () => {
      const n = { ...mixState };
      for (const x of ls) n[x.id] = { ...mixOf(x), muted: !allMuted };
      setMixState(n);
      saveJson(mixKey, n);
    };
    return (
      <div
        className={`person-row refs ${isFolded ? "folded" : ""}`}
        style={{ ["--singer" as string]: "#8a8a96" }}
        onContextMenu={(e) => {
          e.preventDefault();
          openMenu(e, [
            { title: g },
            { label: isFolded ? "Déplier" : "Replier", onClick: toggle },
            { label: allMuted ? "Tout rallumer" : "Tout couper", onClick: muteAll },
          ]);
        }}
      >
        <button
          className="fold"
          title={isFolded ? "Déplier" : "Replier"}
          aria-expanded={!isFolded}
          onClick={toggle}
        >
          {isFolded ? "▸" : "▾"}
        </button>
        <strong className="small">{g}</strong>
        <span className="muted small">
          {ls.length} pistes{heard ? ` · ${heard} allumée${heard > 1 ? "s" : ""}` : ""}
          {isFolded ? ` : ${names}` : ""}
        </span>
        <button
          className={`tog ${allMuted ? "on mute" : ""}`}
          title={allMuted ? "Tout rallumer" : "Tout couper"}
          onClick={muteAll}
        >
          M
        </button>
      </div>
    );
  };
  const singerChip = (t: Track) => (
    <span className="who-chip" style={{ background: t.singer.color, color: fgFor(t.singer.color) }}>
      {t.singer.name}
    </span>
  );

  return (
    <div className="studio">
      <div className="studio-head">
        <a href="#/" className="back" title="Morceaux">
          ←
        </a>
        <h1>{full.project.title}</h1>
        {me.admin && <span className="badge">admin</span>}
        <button
          className="btn small"
          title="Recharger (voix validées par les autres, nouveau mix)"
          disabled={rec !== "idle"}
          onClick={() =>
            reload().then(
              () => setStatus("À jour"),
              (x: Error) => setErr(x.message),
            )
          }
        >
          ↻ Actualiser
        </button>
      </div>

      <div className="transport card">
        <div className="tgroup">
          <button
            className="btn icon"
            title="Au début (Origine)"
            onClick={toStart}
            disabled={rec !== "idle"}
          >
            ⏮
          </button>
          <button
            className="btn icon"
            title="Reculer de 5 s (←, Maj : 1 s)"
            onClick={() => jump(-5)}
            disabled={rec !== "idle"}
          >
            ⏪
          </button>
          <button
            className="btn icon main"
            title="Lecture / pause (Espace)"
            onClick={() => (rec === "rec" ? void stopRec() : void play())}
            disabled={rec === "saving"}
          >
            {playing && rec === "idle" ? "⏸" : "▶"}
          </button>
          <button
            className="btn icon"
            title="Stop : retour au point de départ (Entrée)"
            onClick={stop}
            disabled={rec === "saving"}
          >
            ⏹
          </button>
          <button
            className="btn icon"
            title="Avancer de 5 s (→, Maj : 1 s)"
            onClick={() => jump(5)}
            disabled={rec !== "idle"}
          >
            ⏩
          </button>
          <button
            className={`btn rec ${rec === "rec" ? "on" : ""}`}
            title="Enregistrer (R)"
            onClick={() => (rec === "rec" ? void stopRec() : void startRec())}
            disabled={rec === "saving"}
          >
            {rec === "rec" ? "■ Stop" : "● Enregistrer"}
          </button>
          <span className="clock" ref={timeRef}>
            0:00.0
          </span>
        </div>
        <div className="tgroup">
          <button
            className={`btn small ${loop ? "selected" : ""}`}
            onClick={toggleLoop}
            title="Boucler la sélection, ou la section en cours (L)"
          >
            ⟲ Boucle
          </button>
          <button
            className={`btn small ${prefs.countIn ? "selected" : ""}`}
            onClick={() => setPrefs({ countIn: !prefs.countIn })}
            title="Une mesure de clics avant d'enregistrer, au tempo de l'endroit"
          >
            🥁 Décompte
          </button>
          <button
            className={`btn small ${prefs.noteCue ? "selected" : ""}`}
            onClick={() => setPrefs({ noteCue: !prefs.noteCue })}
            title="Joue ta première note (au piano) avant le décompte"
          >
            🎵 Note de départ
          </button>
          <button
            className={`btn small ${prefs.effects ? "selected" : ""}`}
            onClick={() => {
              setPrefs({ effects: !prefs.effects });
              if (!prefs.effects) setWarn("");
            }}
            title="Tous les effets d'écoute (EQ, compression, réverbe, limiteur). Coupés : plus léger pour l'ordinateur, le calage ne change pas."
          >
            ✨ Effets {prefs.effects ? "" : "coupés"}
          </button>
          {clickLanes.length > 0 && (
            <button
              className={`btn small ${clickLanes.every((l) => !mixOf(l).muted) ? "selected" : ""}`}
              title="Clic pendant tout le morceau"
              onClick={() => {
                const on = clickLanes.every((l) => !mixOf(l).muted);
                const n = { ...mixState };
                for (const l of clickLanes) n[l.id] = { ...mixOf(l), muted: on };
                setMixState(n);
                saveJson(mixKey, n);
              }}
            >
              🥁 Clic
            </button>
          )}
        </div>
        <div className="tgroup">
          <button
            className="btn small"
            onClick={() => setModal({ kind: "downloads" })}
            title="Guides, voix validées, mix, tes prises : tout ce que tu peux télécharger"
          >
            ⤓ Télécharger
          </button>
          <span className="zoom">
            <button
              className="btn small"
              onClick={() => zoom(0.66)}
              title="Zoom avant (Ctrl+molette)"
            >
              +
            </button>
            <button className="btn small" onClick={() => zoom(1.5)} title="Zoom arrière">
              −
            </button>
            <button className="btn small" onClick={fit} title="Tout voir">
              ⤢
            </button>
          </span>
          <span className="meters">
            <span className="mlabel">micro</span>
            <span className="mini-meter" title="Niveau du micro">
              <span ref={levelRef} />
            </span>
            {clipLive && <span className="badge clip">⚠ sature</span>}
            {gateLive && (
              <span className="badge clip" title={GATE_TEXT}>
                ⚠ anomalie du signal micro
              </span>
            )}
          </span>
        </div>
        <div className="hint">
          {sel
            ? `Sélection ${fmtTime(sel.a, rate)} → ${fmtTime(sel.b, rate)} : l'enregistrement remplace ce passage · ⧉ sur ta piste : le dupliquer plus loin. Échap : annuler.`
            : "Glisse sur la règle pour choisir un passage. Clic droit (ou appui long) : menu de l'endroit · Bande du haut : glisse le cadre pour avancer · 🔍 ou Ctrl+molette : zoom · Maj+molette : défiler · Espace : lecture/pause · Entrée : stop · ←/→ : 5 s · L : boucle · R : enregistrer"}
        </div>
        <div className="cue" ref={cueRef} style={{ display: "none" }} />
      </div>
      {(status || err || pending || warn) && (
        <div className={`statusbar ${err ? "error" : warn ? "warn" : ""}`}>
          <div>
            {warn && <div>{warn}</div>}
            {(err || status) && <div>{err || status}</div>}
          </div>
          {pending && (
            <button
              className="btn small"
              onClick={() => void pending.retry().catch((x: Error) => setErr(x.message))}
            >
              Réessayer l'envoi
            </button>
          )}
          <button className="x" onClick={() => (setErr(""), setStatus(""), setWarn(""))}>
            ✕
          </button>
        </div>
      )}

      <div className="lanes card" ref={lanesRef}>
        <div className="lane overview">
          <div className="lane-head">
            <label className="zoom-slider" title="Zoom (aussi Ctrl+molette)">
              🔍
              <input
                type="range"
                min={0}
                max={1000}
                value={zoomPos(view.fpp)}
                onChange={(e) => setZoomPos(Number(e.target.value))}
              />
            </label>
          </div>
          <TimeCanvas
            view={{ start: 0, fpp: frames / canvasW() }}
            height={OVERVIEW_H}
            title="Vue d'ensemble : glisse le cadre pour avancer dans le morceau, clique pour y aller"
            deps={[meta.markers, meta.bonusFrom, sel, frames, view.start, view.fpp]}
            draw={(g, w, h) => drawOverview(g, w, h, frames, meta.markers, view, w, sel)}
            onClick={(f) => centerOn(f)}
            onMenu={(f, e) => openMenu(e, placeItems(f))}
            onDrag={(a, b, done) => {
              if (!ovDrag.current) {
                const span = canvasW() * view.fpp;
                ovDrag.current = {
                  start: view.start,
                  inside: a >= view.start && a <= view.start + span,
                };
              }
              const d = ovDrag.current;
              if (d.inside) {
                const span = canvasW() * view.fpp;
                setView((v) => ({
                  ...v,
                  start: Math.max(0, Math.min(frames - span / 2, d.start + (b - a))),
                }));
              } else centerOn(b);
              if (done) ovDrag.current = null;
            }}
          />
        </div>
        <div className="lane ruler">
          <div className="lane-head" ref={headRef}>
            {meta.markers.length > 0 && (
              <select
                className="markers"
                value=""
                onChange={(e) => seek(Number(e.target.value), "left")}
                title="Aller à"
              >
                <option value="">Aller à…</option>
                {meta.markers.map((m, i) => (
                  <option key={i} value={m.frame}>
                    {m.label}
                  </option>
                ))}
              </select>
            )}
          </div>
          <TimeCanvas
            view={view}
            height={RULER_H}
            deps={[meta.markers, meta.bonusFrom, sel, loop, frames]}
            draw={(g, w, h) => drawRuler(g, w, h, view, rate, frames, meta.markers, sel, loop)}
            onClick={(f) => {
              setSel(null);
              setLoop(false);
              seek(f);
            }}
            onDrag={onRulerDrag}
            onMenu={(f, e) => openMenu(e, placeItems(f))}
            className="ruler-canvas"
          />
        </div>

        {lanes.map((l, li) => {
          const a = laneAudio(l);
          const m = mixOf(l);
          const off = anySolo ? !m.solo : m.muted;
          if (l.kind !== "track") {
            const icon = l.kind === "mix" ? "🎚" : (KIND_ICON[l.ref.kind] ?? "🎵");
            const g = l.kind === "ref" ? refGroup.get(l.ref.id) : undefined;
            const prevL = lanes[li - 1];
            const gHead =
              g && !(prevL?.kind === "ref" && refGroup.get(prevL.ref.id) === g)
                ? groupRow(g)
                : null;
            if (g && groupFolded(g)) return gHead && <Fragment key={l.id}>{gHead}</Fragment>;
            const label =
              l.kind === "mix" ? "Mix principal" : g ? l.ref.name.slice(g.length + 3) : l.ref.name;
            return (
              <Fragment key={l.id}>
                {gHead}
                <div className={`lane-group ${l.kind}${g ? " in-group" : ""}`}>
                  <div className={`lane ${l.kind}`}>
                    <div className="lane-head" onContextMenu={headMenu(l)}>
                      <div className="lane-title" title={label}>
                        <span className="icon">{icon}</span>
                        <span className="name">{label}</span>
                        {l.kind === "mix" && mixes.length > 0 && (
                          <select
                            value={l.mix.id}
                            onChange={(e) => setMixSel(e.target.value)}
                            title={l.mix.notes}
                          >
                            {mixes.map((x) => (
                              <option key={x.id} value={x.id}>
                                v{x.n}
                              </option>
                            ))}
                          </select>
                        )}
                        {l.kind === "mix" && (
                          <a
                            href={`${l.mix.url}?download=1`}
                            className="dl"
                            title="Télécharger le mix"
                          >
                            ⤓
                          </a>
                        )}
                        {l.kind === "ref" && (
                          <a
                            href={`${l.ref.url}?download=1`}
                            className="dl"
                            title={`Télécharger « ${l.ref.name} »`}
                          >
                            ⤓
                          </a>
                        )}
                      </div>
                      {mixCtl(l, null)}
                    </div>
                    <TimeCanvas
                      view={view}
                      height={LANE_H}
                      deps={[a.peaks, sel, off, frames]}
                      draw={(g, w, h) =>
                        drawWave(
                          g,
                          w,
                          h,
                          view,
                          frames,
                          sel,
                          a.peaks,
                          a.start,
                          l.kind === "mix" ? "#d10a72" : "#5a5a6e",
                          off,
                          waits(l, l.kind === "mix" ? l.mix.url : l.ref.url)
                            ? WAIT_TEXT
                            : undefined,
                        )
                      }
                      onClick={(f) => seek(f)}
                      onDrag={onRulerDrag}
                      onMenu={(f, e) => laneMenu(l, e, f)}
                    />
                  </div>
                  {fxRow(l, null)}
                </div>
              </Fragment>
            );
          }
          const t = l.track;
          const color = t.singer.color;
          const last = t.versions[t.versions.length - 1];
          const modified = !!last && l.live && t.updatedAt > last.createdAt;
          const isArmed = armed === t.id;
          const expanded = open[t.id] ?? false;
          const tn = takeN(t);
          const voice = `${pisteName(t.piste)}${t.label ? ` · ${t.label}` : ""}`;
          const prev = lanes[li - 1];
          const head =
            prev?.kind === "track" && prev.track.singer.id === t.singer.id ? null : personRow(t);
          if (folded[t.singer.id]) return head && <Fragment key={l.id}>{head}</Fragment>;
          return (
            <Fragment key={l.id}>
              {head}
              <div
                className={`track ${t.mine ? "mine" : "other"} ${isArmed ? "armed" : ""}`}
                style={{ ["--singer" as string]: color }}
              >
                <div className="lane">
                  <div className="lane-head" onContextMenu={headMenu(l)}>
                    <div className="lane-title" title={`${t.singer.name} — ${voice}`}>
                      {t.mine && (
                        <button
                          className={`arm ${isArmed ? "on" : ""}`}
                          title="Piste à enregistrer"
                          onClick={() => setArmed(isArmed ? null : t.id)}
                        >
                          ●
                        </button>
                      )}
                      {singerChip(t)}
                      <span className="name">{voice}</span>
                      {last ? (
                        <span
                          className={`badge ${modified ? "warn" : "ok"}`}
                          title={`${modified ? "Modifiée depuis la validation" : "Validée"}${last.note ? ` : ${last.note}` : ""}`}
                        >
                          v{last.n}
                          {modified ? "*" : "✓"}
                        </span>
                      ) : (
                        l.live && (
                          <span className="badge" title="Pas encore validée">
                            …
                          </span>
                        )
                      )}
                    </div>
                    <div className="lane-ctl">
                      {mixCtl(l, a.trim)}
                      {l.live && !t.mine && (
                        <button
                          className={`tog ${expanded ? "on" : ""}`}
                          title="Prises"
                          onClick={() => setOpen({ ...open, [t.id]: !expanded })}
                        >
                          {t.takes?.length ?? 0}▾
                        </button>
                      )}
                    </div>
                    {t.mine && (
                      <div className="lane-actions">
                        <button
                          className={`tog takes ${expanded ? "on" : ""}`}
                          title={`${t.takes?.length ?? 0} prise(s) : afficher / cacher`}
                          onClick={() => setOpen({ ...open, [t.id]: !expanded })}
                        >
                          {t.takes?.length ?? 0} {expanded ? "▴" : "▾"}
                        </button>
                        <button
                          className="btn small accent"
                          disabled={!t.comp.segments.length || rec !== "idle"}
                          onClick={() => setModal({ kind: "validate", track: t })}
                        >
                          ✓ Valider
                        </button>
                        <button
                          className="btn small"
                          title="Importer une prise (fichier audio, p. ex. corrigé dans Logic)"
                          onClick={() => pickImport(t)}
                        >
                          ⤒
                        </button>
                        <a
                          className="btn small"
                          href={`/api/tracks/${t.id}/export`}
                          title="Télécharger toutes mes prises + les guides (zip, calés au début du morceau) pour Logic ou un autre logiciel"
                        >
                          ⤓
                        </a>
                        {sel && t.comp.segments.some((s) => s.start < sel.b && s.end > sel.a) && (
                          <button
                            className="btn small"
                            title="Dupliquer la sélection plus loin sur cette piste (calé sur les mesures)"
                            disabled={rec !== "idle"}
                            onClick={() => setModal({ kind: "dup", track: t, a: sel.a, b: sel.b })}
                          >
                            ⧉
                          </button>
                        )}
                        {sel && t.comp.segments.length > 0 && (
                          <button
                            className="btn small"
                            title="Silence sur la sélection"
                            onClick={() => saveComp(t, clearRange(t.comp, sel.a, sel.b), 0)}
                          >
                            ⌫
                          </button>
                        )}
                        <button
                          className="btn small"
                          title="Plus d'actions (aussi : clic droit sur la piste)"
                          onClick={(e) =>
                            setMenu({
                              x: 0,
                              y: 0,
                              anchor: e.currentTarget.getBoundingClientRect(),
                              items: [
                                ...trackItems(l, null),
                                { sep: true },
                                {
                                  node: (
                                    <label className="check">
                                      Fondu entre prises
                                      <input
                                        type="number"
                                        min={0}
                                        max={200}
                                        defaultValue={t.comp.fadeMs}
                                        style={{ width: "4.5rem" }}
                                        onChange={(e) =>
                                          saveComp(t, {
                                            ...t.comp,
                                            fadeMs: Math.max(
                                              0,
                                              Math.min(200, Number(e.target.value) || 0),
                                            ),
                                          })
                                        }
                                      />
                                      ms
                                    </label>
                                  ),
                                },
                              ],
                            })
                          }
                        >
                          ⋯
                        </button>
                      </div>
                    )}
                  </div>
                  <TimeCanvas
                    view={view}
                    height={t.mine ? LANE_H + 8 : LANE_H}
                    deps={[a.peaks, sel, off, t.comp, frames, color]}
                    draw={(g, w, h) =>
                      l.live
                        ? drawComp(
                            g,
                            w,
                            h,
                            view,
                            frames,
                            sel,
                            t.comp,
                            tn,
                            a.peaks,
                            off,
                            waveColor(color),
                          )
                        : drawWave(
                            g,
                            w,
                            h,
                            view,
                            frames,
                            sel,
                            a.peaks,
                            0,
                            waveColor(color),
                            off,
                            waits(l, t.versions[t.versions.length - 1]?.url)
                              ? WAIT_TEXT
                              : undefined,
                          )
                    }
                    onClick={(f) => seek(f)}
                    onDrag={onRulerDrag}
                    onMenu={(f, e) => laneMenu(l, e, f)}
                  />
                </div>
                {fxRow(l, a.trim)}
                {l.live &&
                  expanded &&
                  (t.takes ?? [])
                    .slice()
                    .reverse()
                    .map((k) => {
                      const ta = takes.current.get(k.id) ?? null;
                      const laneKey = `take:${k.id}`;
                      const used = t.comp.segments.some((s) => s.take === k.id);
                      const vd = ta ? verdict(ta.level) : null;
                      return (
                        <div key={k.id} className={`lane take ${used ? "used" : ""}`}>
                          <div className="lane-head" onContextMenu={headMenu(l, k)}>
                            <div className="lane-title">
                              <span className="dot" style={{ background: takeColor(k.n) }} />
                              Prise {k.n}
                              {k.label ? ` · ${k.label}` : ""}
                              {k.source === "import" && <span className="badge">import</span>}
                              {k.addedBy && (
                                <span className="badge" title={`Ajoutée par ${k.addedBy}`}>
                                  par {k.addedBy}
                                </span>
                              )}
                              {k.source === "copy" && <span className="badge">copie</span>}
                              {vd && vd.kind !== "ok" && (
                                <span
                                  className={`badge ${vd.kind === "clip" ? "clip" : "warn"}`}
                                  title={vd.text}
                                >
                                  ⚠ {vd.kind === "clip" ? "sature" : "faible"}
                                </span>
                              )}
                            </div>
                            {l.editable && (
                              <div className="lane-ctl">
                                <button
                                  className={`tog ${moving === k.id ? "on" : ""}`}
                                  title={
                                    moving === k.id
                                      ? "Glisser la prise la déplace (clic pour arrêter)"
                                      : "Déplacer la prise à la souris : glisse-la, puis 🧲 pour la caler"
                                  }
                                  onClick={() => setMoving(moving === k.id ? null : k.id)}
                                >
                                  ✥
                                </button>
                                <button
                                  className="tog"
                                  title="Caler automatiquement (affine autour de sa place actuelle)"
                                  onClick={() => void autoAlign(t, k)}
                                >
                                  🧲
                                </button>
                                <button
                                  className="tog"
                                  title="Décaler de 5 ms plus tôt (Maj : 1 ms)"
                                  onClick={(e) => void nudge(t, k, e.shiftKey ? -1 : -5)}
                                >
                                  ◀
                                </button>
                                <button
                                  className="tog"
                                  title="Décaler de 5 ms plus tard (Maj : 1 ms)"
                                  onClick={(e) => void nudge(t, k, e.shiftKey ? 1 : 5)}
                                >
                                  ▶
                                </button>
                                <button
                                  className="tog"
                                  title="Supprimer la prise"
                                  onClick={() => removeTake(t, k)}
                                >
                                  ✕
                                </button>
                              </div>
                            )}
                          </div>
                          <TimeCanvas
                            view={view}
                            height={TAKE_H}
                            deps={[
                              ta?.peaks,
                              k.startFrame,
                              t.comp,
                              drag?.lane === laneKey ? drag : null,
                              moving === k.id ? moveD : 0,
                              frames,
                            ]}
                            draw={(g, w, h) =>
                              drawTake(
                                g,
                                w,
                                h,
                                view,
                                frames,
                                drag?.lane === laneKey
                                  ? { a: Math.min(drag.a, drag.b), b: Math.max(drag.a, drag.b) }
                                  : null,
                                t.comp,
                                {
                                  id: k.id,
                                  n: k.n,
                                  startFrame: k.startFrame + (moving === k.id ? moveD : 0),
                                },
                                ta?.peaks ?? null,
                              )
                            }
                            title={
                              l.editable
                                ? `Clic : prendre cette prise pour ${markersSorted.length ? "la section" : "ce passage"} · Glisser : prendre la zone glissée · Clic droit : plus de choix`
                                : undefined
                            }
                            onClick={
                              l.editable && ta
                                ? (f) =>
                                    saveComp(
                                      t,
                                      pickAt(
                                        t.comp,
                                        { ...ta, startFrame: k.startFrame },
                                        f,
                                        frames,
                                        markersSorted.length ? sectionAt(f) : undefined,
                                      ),
                                      0,
                                    )
                                : (f) => seek(f)
                            }
                            onMenu={(f, e) => laneMenu(l, e, f, k)}
                            onDrag={
                              l.editable && ta && moving === k.id
                                ? (a0, b0, done) => {
                                    const d = Math.round(b0 - a0);
                                    if (!done) return setMoveD(d);
                                    setMoveD(0);
                                    if (Math.abs(d) > rate * 0.001) {
                                      void moveTake(t, k, k.startFrame + d);
                                      setStatus(
                                        `Prise ${k.n} déplacée de ${(d / rate).toFixed(2)} s. 🧲 pour la caler précisément.`,
                                      );
                                    }
                                  }
                                : l.editable && ta
                                  ? (a0, b0, done) => {
                                      const lo = Math.max(0, k.startFrame, Math.min(a0, b0));
                                      const hi = Math.min(
                                        frames,
                                        k.startFrame + ta.data.length,
                                        Math.max(a0, b0),
                                      );
                                      if (!done) return setDrag({ lane: laneKey, a: lo, b: hi });
                                      setDrag(null);
                                      if (hi - lo > rate * 0.02)
                                        saveComp(t, setRange(t.comp, k.id, lo, hi), 0);
                                    }
                                  : undefined
                            }
                          />
                        </div>
                      );
                    })}
              </div>
            </Fragment>
          );
        })}

        <div className="lane-group masterlane">
          <div className="lane master">
            <div className="lane-head">
              <div className="lane-title">
                <span className="icon">🎚</span>
                <span className="name">Master (ton écoute)</span>
              </div>
              <div className="lane-ctl">
                <span className="mini-meter out" title="Sortie">
                  <span ref={outRef} />
                </span>
                <button
                  className={`tog fx on ${fxOpen === "master" ? "open" : ""}`}
                  onClick={() => setFxOpen(fxOpen === "master" ? null : "master")}
                  title="EQ, compression, limiteur, réverbe"
                >
                  FX
                </button>
              </div>
            </div>
            <div className="master-body">
              {fxOpen === "master" ? (
                <MasterPanel m={masterFx} preset={MASTER_DEFAULT} onChange={setMaster} />
              ) : (
                <span className="muted small">
                  {prefs.effects ? "" : "✨ Effets coupés (rien n'est calculé) — "}EQ{" "}
                  {masterFx.low || masterFx.mid || masterFx.high ? "réglée" : "à plat"} ·
                  compression {Math.round(masterFx.glue * 100)} % · limiteur{" "}
                  {masterFx.limiter ? "actif" : "coupé"} · réverbe {masterFx.rev > 0 ? "+" : ""}
                  {masterFx.rev} dB — effets d'écoute seulement : les prises et les exports restent
                  bruts.
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="playhead" ref={playheadRef} />
      </div>

      <div className="studio-foot">
        <button className="btn accent" onClick={() => setModal({ kind: "add" })}>
          + Ma voix
        </button>
        <span className="muted small">
          Chaque voix validée apparaît chez les autres, coupée par défaut (bouton M). Ton mix
          d'écoute est gardé sur cet appareil.
        </span>
      </div>

      <input
        ref={fileRef}
        type="file"
        accept="audio/*,.wav,.aif,.aiff,.flac,.mp3,.m4a"
        hidden
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f && importFor.current)
            void importTake(importFor.current.track, f, importFor.current.from);
        }}
      />

      {modal?.kind === "add" && (
        <Modal title="Quelle voix chantes-tu ?" onClose={() => setModal(null)}>
          <label>
            Précision (facultatif)
            <input
              value={trackLabel}
              onChange={(e) => setTrackLabel(e.target.value)}
              maxLength={40}
              placeholder="ex. octave du dessous, doublure…"
            />
          </label>
          <div className="chips">
            {pistes.map((p) => (
              <button
                key={p.id}
                className="chip big"
                onClick={async () => {
                  try {
                    const { track } = await api.addTrack(full.project.id, p.id, trackLabel.trim());
                    setTrackLabel("");
                    setFull((f) =>
                      f ? { ...f, tracks: [...f.tracks, { ...track, mine: true }] } : f,
                    );
                    setArmed(track.id);
                    setModal(null);
                    setStatus(
                      `« ${p.name} » ajoutée : choisis un passage (ou pas) et appuie sur ● Enregistrer.`,
                    );
                  } catch (x) {
                    setErr((x as Error).message);
                  }
                }}
              >
                {p.name}
              </button>
            ))}
          </div>
          <p className="muted small">
            Tu peux chanter une voix déjà prise par quelqu'un : ça fait des doublures.{" "}
            <TutoLink ep={6} />
          </p>
        </Modal>
      )}
      {modal?.kind === "move" && (
        <MoveModal
          take={modal.take}
          bar={barFrames()}
          beatsPerBar={Math.max(1, full.project.meta.beatsPerBar ?? 4)}
          rate={rate}
          onClose={() => setModal(null)}
          onOk={async (d) => {
            await moveTake(modal.track, modal.take, modal.take.startFrame + d);
            setStatus(
              `Prise ${modal.take.n} déplacée de ${(d / rate).toFixed(2)} s. 🧲 pour la caler précisément.`,
            );
          }}
        />
      )}
      {modal?.kind === "dup" && (
        <DupModal
          {...modal}
          name={`${pisteName(modal.track.piste)}${modal.track.label ? ` · ${modal.track.label}` : ""}`}
          bars={barStarts(meta, frames, rate)}
          markers={markersSorted}
          frames={frames}
          rate={rate}
          playhead={engine.current?.position() ?? 0}
          onClose={() => setModal(null)}
          onOk={(dest) => duplicate(modal.track, modal.a, modal.b, dest)}
        />
      )}
      {modal?.kind === "downloads" && (
        <Modal title="Télécharger" onClose={() => setModal(null)}>
          <div className="dl-list">
            <button className="btn accent" onClick={() => void downloadMyMix()}>
              ⤓ Mon mix (WAV)
            </button>
            <span className="muted">
              Ce que tu entends, exactement : pistes allumées ou en solo, volumes, panoramiques,
              effets et master, du début à la fin du morceau, en stéréo.
            </span>
            <a className="btn accent" href={`/api/projects/${pid}/stems`} download>
              ⤓ Tout en un zip
            </a>
            <span className="muted">
              Les guides{full.tracks.some((t) => t.versions.length) ? ", les voix validées" : ""}
              {mixes.length ? " et le dernier mix" : ""}, tous calés au début du morceau : posés au
              début d'un projet Logic, Audacity ou GarageBand, ils tombent ensemble.
            </span>
            <a className="btn accent" href={`/api/projects/${pid}/logic`} download>
              ⤓ Projet Logic Pro
            </a>
            <span className="muted">
              La même chose, déjà rangée dans un projet Logic Pro (tempo, marqueurs, une piste par
              guide et par voix, les notes de chaque voix en MIDI). Dézippe-le et ouvre le fichier
              .logicx. Les volumes, mutes et effets ne sont pas repris.
            </span>
            <h3>Guides</h3>
            {full.refs.map((r) => (
              <a key={r.id} href={`${r.url}?download=1`} download>
                {KIND_ICON[r.kind] ?? "🎵"} {r.name}
              </a>
            ))}
            {mixes.length > 0 && <h3>Mix principal</h3>}
            {[...mixes].reverse().map((x) => (
              <a key={x.id} href={`${x.url}?download=1`} download>
                🎚 Mix v{x.n}
                {x.notes ? ` · ${x.notes}` : ""}
              </a>
            ))}
            {full.tracks.some((t) => t.versions.length) && <h3>Voix validées</h3>}
            {full.tracks
              .filter((t) => t.versions.length)
              .map((t) => {
                const v = t.versions[t.versions.length - 1]!;
                return (
                  <a key={t.id} href={`${v.url}?download=1`} download>
                    🎤 {t.singer.name} · {voiceOf(t)} (v{v.n})
                  </a>
                );
              })}
            {me.admin && full.tracks.some((t) => !t.mine && t.takes?.length) && (
              <h3>Prises de tout le monde (admin)</h3>
            )}
            {me.admin &&
              full.tracks
                .filter((t) => !t.mine && t.takes?.length)
                .map((t) => (
                  <div key={t.id} className="row">
                    <span>
                      {t.singer.name} · {voiceOf(t)} ({t.takes!.length} prise
                      {t.takes!.length > 1 ? "s" : ""})
                    </span>
                    <button
                      className="btn small"
                      disabled={!t.comp.segments.length}
                      onClick={() => downloadComp(t)}
                    >
                      son montage (WAV)
                    </button>
                    <a
                      className="btn small"
                      href={`/api/tracks/${t.id}/export?format=logic`}
                      download
                    >
                      projet Logic
                    </a>
                    <a className="btn small" href={`/api/tracks/${t.id}/export`} download>
                      ses prises + guides (zip)
                    </a>
                  </div>
                ))}
            {myTracks.length > 0 && <h3>Mes pistes</h3>}
            {myTracks.map((t) => (
              <div key={t.id} className="row">
                <button
                  className="btn small"
                  disabled={!t.comp.segments.length}
                  onClick={() => downloadComp(t)}
                >
                  {voiceOf(t)} : mon montage (WAV)
                </button>
                {t.takes?.length ? (
                  <a
                    className="btn small"
                    href={`/api/tracks/${t.id}/export?format=logic`}
                    download
                  >
                    projet Logic Pro (prises, montage, guides)
                  </a>
                ) : null}
                <a className="btn small" href={`/api/tracks/${t.id}/export`} download>
                  toutes mes prises + guides (zip de WAV)
                </a>
              </div>
            ))}
          </div>
          <p className="muted small">
            Astuce : clic droit (ou appui long) sur une piste ou une prise pour la télécharger
            seule.
          </p>
        </Modal>
      )}
      {menu && <Menu m={menu} onClose={closeMenu} />}
      {modal?.kind === "validate" && (
        <ValidateModal
          track={modal.track}
          name={pisteName(modal.track.piste)}
          onClose={() => setModal(null)}
          onOk={validate}
        />
      )}
      {modal?.kind === "confirm" && (
        <Modal title={modal.title} onClose={() => setModal(null)}>
          <p>{modal.text}</p>
          <div className="row">
            <button
              className="btn accent"
              onClick={async () => {
                try {
                  await modal.ok();
                } catch (x) {
                  setErr((x as Error).message);
                }
                setModal(null);
              }}
            >
              Oui
            </button>
            <button className="btn" onClick={() => setModal(null)}>
              Annuler
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

/** Move a whole take by bars, beats or seconds (e.g. a file recorded without the count-in). */
function MoveModal(p: {
  take: Take;
  bar: number;
  beatsPerBar: number;
  rate: number;
  onClose: () => void;
  onOk: (frames: number) => Promise<void>;
}) {
  const [n, setN] = useState(0);
  const [unit, setUnit] = useState<"bar" | "beat" | "s">("bar");
  const [busy, setBusy] = useState(false);
  const size = unit === "bar" ? p.bar : unit === "beat" ? p.bar / p.beatsPerBar : p.rate;
  const d = Math.round(n * size);
  return (
    <Modal title={`Déplacer la prise ${p.take.n}`} onClose={p.onClose}>
      <label>
        Décaler de
        <span className="row">
          <button className="btn small" onClick={() => setN(n - 1)}>
            −
          </button>
          <input
            type="number"
            step={unit === "s" ? 0.1 : 1}
            value={n}
            onChange={(e) => setN(Number(e.target.value) || 0)}
            style={{ width: "5em" }}
          />
          <button className="btn small" onClick={() => setN(n + 1)}>
            +
          </button>
          <select value={unit} onChange={(e) => setUnit(e.target.value as typeof unit)}>
            <option value="bar">mesure(s)</option>
            <option value="beat">temps</option>
            <option value="s">seconde(s)</option>
          </select>
        </span>
      </label>
      <p className="muted small">
        {n === 0
          ? "Positif = plus tard, négatif = plus tôt."
          : `${d > 0 ? "Plus tard" : "Plus tôt"} de ${(Math.abs(d) / p.rate).toFixed(2)} s. Ensuite, 🧲 « Caler automatiquement » affine au millième.`}
      </p>
      <div className="row">
        <button
          className="btn accent"
          disabled={!d || busy}
          onClick={async () => {
            setBusy(true);
            await p.onOk(d);
            p.onClose();
          }}
        >
          Déplacer
        </button>
        <button className="btn" onClick={p.onClose}>
          Annuler
        </button>
      </div>
    </Modal>
  );
}

/** Where to copy a passage: whole bars later (or earlier), so it lands at the same place in the bar. */
function DupModal(p: {
  track: Track;
  a: number;
  b: number;
  name: string;
  bars: number[];
  markers: { frame: number; label: string }[];
  frames: number;
  rate: number;
  playhead: number;
  onClose: () => void;
  onOk: (dest: number) => Promise<void>;
}) {
  const { a, b, bars, rate, frames } = p;
  const tol = 0.05 * rate;
  const barAt = (f: number) => {
    let i = -1;
    for (let k = 0; k < bars.length && bars[k]! <= f + tol; k++) i = k;
    return i;
  };
  const i0 = barAt(a);
  const grid = i0 >= 0;
  const len = b - a;
  const nBars = grid ? Math.max(1, barAt(b - tol) - i0 + 1) : 0;
  const atHead = grid ? barAt(p.playhead) - i0 : 0;
  const destOf = (k: number) =>
    grid ? (bars[i0 + k] ?? NaN) + (a - bars[i0]!) : a + Math.round(k * p.rate);
  const [shift, setShift] = useState(
    grid ? (atHead !== 0 && Math.abs(atHead) >= nBars ? atHead : nBars) : Math.round(len / rate),
  );
  const [busy, setBusy] = useState(false);
  const dest = destOf(shift);
  const ok = shift !== 0 && Number.isFinite(dest) && dest >= 0 && dest < frames - 0.05 * rate;
  const overlap = ok && dest < b && dest + len > a;
  const section = (f: number) =>
    [...p.markers].reverse().find((m) => m.frame <= f + tol)?.label ?? "";
  const unit = grid ? "mesure" : "seconde";
  return (
    <Modal title={`Dupliquer un passage de « ${p.name} »`} onClose={p.onClose}>
      <p>
        Passage {fmtTime(a, rate)} → {fmtTime(b, rate)}
        {grid ? ` (${nBars} mesure${nBars > 1 ? "s" : ""})` : ""}, {section(a) || "début"}.
      </p>
      <label>
        Décaler de
        <span className="row">
          <button className="btn small" onClick={() => setShift(shift - 1)}>
            −
          </button>
          <input
            type="number"
            value={shift}
            onChange={(e) => setShift(Math.round(Number(e.target.value) || 0))}
            style={{ width: "5em" }}
          />
          <button className="btn small" onClick={() => setShift(shift + 1)}>
            +
          </button>
          {unit}
          {Math.abs(shift) > 1 ? "s" : ""}
        </span>
      </label>
      {grid && (
        <div className="row">
          <button className="btn small" onClick={() => setShift(nBars)}>
            Juste après
          </button>
          {atHead !== 0 && (
            <button
              className="btn small"
              onClick={() => setShift(atHead)}
              title="La mesure où est la tête de lecture"
            >
              À la tête de lecture
            </button>
          )}
        </div>
      )}
      <p className={ok ? "" : "error-text"}>
        {ok
          ? `→ arrive à ${fmtTime(dest, rate)} → ${fmtTime(Math.min(frames, dest + len), rate)}${section(dest) ? `, ${section(dest)}` : ""}${dest + len > frames ? " (coupé à la fin du morceau)" : ""}.`
          : "En dehors du morceau."}
      </p>
      <p className="muted small">
        La copie devient une nouvelle prise « copie » et remplace ce qu'il y avait à cet endroit sur
        ta piste{overlap ? " (elle chevauche le passage d'origine)" : ""}. La prise garde la phrase
        entière autour de ta sélection, seule la sélection est utilisée : tu peux élargir la coupe
        ensuite. Tes autres prises restent : un clic sur l'une d'elles remet son passage.
      </p>
      <div className="row">
        <button
          className="btn accent"
          disabled={!ok || busy}
          onClick={async () => {
            setBusy(true);
            await p.onOk(dest);
            p.onClose();
          }}
        >
          {busy ? "Copie…" : "Dupliquer"}
        </button>
        <button className="btn" onClick={p.onClose}>
          Annuler
        </button>
      </div>
    </Modal>
  );
}

function ValidateModal({
  track,
  name,
  onClose,
  onOk,
}: {
  track: Track;
  name: string;
  onClose: () => void;
  onOk: (t: Track, note: string) => Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  return (
    <Modal title={`Valider « ${name} » ?`} onClose={onClose}>
      <p>
        {track.mine ? "Ton comp actuel" : `Le montage actuel de ${track.singer.name}`} est envoyé
        tel quel (brut, sans les effets d'écoute). Les autres le verront (coupé par défaut) et il
        pourra entrer dans le mix principal. <TutoLink ep={9} />
      </p>
      <label>
        Un mot pour le mixeur (facultatif)
        <input
          value={note}
          onChange={(e) => setNote(e.target.value)}
          maxLength={300}
          placeholder="ex. la fin est un peu juste"
        />
      </label>
      {err && <div className="error-text">{err}</div>}
      <div className="row">
        <button
          className="btn accent"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              await onOk(track, note);
              onClose();
            } catch (x) {
              setErr((x as Error).message);
              setBusy(false);
            }
          }}
        >
          {busy ? "Envoi…" : "Valider"}
        </button>
        <button className="btn" onClick={onClose}>
          Annuler
        </button>
      </div>
    </Modal>
  );
}

/** The phrase around [a, b) in `data`: widened on each side to the nearest pause (>= 150 ms quieter
 * than a tenth of the selection's level, or -50 dBFS), at most 6 s away; 2 s when no pause is found. */
function phraseBounds(data: Float32Array, a: number, b: number, rate: number) {
  const w = Math.max(1, Math.round(rate * 0.01));
  const rms = (i: number) => {
    let e = 0;
    const z = Math.min(data.length, i + w);
    for (let k = Math.max(0, i); k < z; k++) e += (data[k] ?? 0) ** 2;
    return Math.sqrt(e / Math.max(1, z - Math.max(0, i)));
  };
  let sel = 0;
  for (let i = a; i < b; i += w) sel = Math.max(sel, rms(i));
  const quiet = Math.max(0.00316, sel * 0.1);
  const need = 15; // windows of 10 ms in a row
  const reach = Math.round(rate * 6);
  const walk = (from: number, step: number, limit: number) => {
    let run = 0;
    for (let i = from; step < 0 ? i >= limit : i < limit; i += step * w) {
      run = rms(i) < quiet ? run + 1 : 0;
      if (run >= need) return i;
    }
    return -1;
  };
  const l = walk(a - w, -1, Math.max(0, a - reach));
  const r = walk(b, 1, Math.min(data.length, b + reach));
  return {
    a: l >= 0 ? l : Math.max(0, a - Math.round(rate * 2)),
    b: r >= 0 ? Math.min(data.length, r + w) : Math.min(data.length, b + Math.round(rate * 2)),
  };
}
