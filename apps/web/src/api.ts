import { tr, tServer } from "./i18n";
/** Server API (see apps/server/src/api.ts). */
export interface Singer {
  id: string;
  name: string;
  color: string;
  /** an admin's name: with the admin password (optional when picking it), sees everyone's takes */
  admin?: boolean;
}
export interface Piste {
  id: string;
  name: string;
  /** note onsets [frame, midi] (starting-note cue) */
  notes?: [number, number][];
  guide?: string;
  color?: string;
}
export interface Meta {
  pistes: Piste[];
  markers: { frame: number; label: string }[];
  bpm?: number;
  beatsPerBar?: number;
  beatFrame?: number;
  /** start of the optional (bonus) part: still recordable, shown hatched */
  bonusFrom?: number;
  /** beat map (songs that change tempo): frames, `acc` on bar starts */
  beats?: { frame: number; acc: boolean }[];
  notes?: string;
}
export interface Project {
  id: string;
  title: string;
  sampleRate: number;
  frames: number;
  meta: Meta;
  archived: boolean;
}
export interface ProjectCard extends Project {
  tracks: number;
  lastMix: number | null;
}
export interface Ref {
  id: string;
  name: string;
  kind: string;
  startFrame: number;
  frames: number;
  channels: number;
  gainDb: number;
  muted: boolean;
  url: string;
}
export interface Segment {
  take: string;
  start: number;
  end: number;
}
export interface Comp {
  segments: Segment[];
  fadeMs: number;
}
export interface Take {
  id: string;
  n: number;
  startFrame: number;
  frames: number;
  source: "rec" | "import" | "seed" | "copy";
  latencyMs: number | null;
  label: string;
  createdAt: number;
  /** who sent it, when not the track's singer (an admin importing a corrected take) */
  addedBy: string | null;
  /** the take it was made from (a corrected bounce of that take) */
  parent: string | null;
  /** put away: folded under "Archives" and left out of the exports, unless the comp uses it */
  archived: boolean;
  url: string;
}
export interface Version {
  id: string;
  n: number;
  frames: number;
  note: string;
  comp: Comp;
  createdAt: number;
  /** already processed elsewhere (EQ, compression...): heard without the listening effects */
  processed?: boolean;
  url: string;
}
export interface Track {
  id: string;
  singer: Singer;
  piste: string;
  label: string;
  comp: Comp;
  createdAt: number;
  updatedAt: number;
  versions: Version[];
  takes: Take[] | null;
  mine: boolean;
}
export interface Mix {
  id: string;
  n: number;
  frames: number;
  notes: string;
  versions: string[];
  createdAt: number;
  url: string;
}
export interface ProjectFull {
  project: Project;
  refs: Ref[];
  tracks: Track[];
  mixes: Mix[];
}
export interface LabFile {
  id: string;
  kind: "test" | "upload";
  name: string;
  title: string;
  note: string;
  goal?: string;
  steps?: string;
  expected?: string;
  test?: string;
  code?: string;
  group?: string;
  order?: number;
  result?: "" | "ok" | "ko";
  size: number;
  createdAt: number;
}
export interface Me {
  singer: Singer | null;
  admin: boolean;
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    credentials: "same-origin",
  });
  const data = (await r.json().catch(() => ({}))) as T & { error?: string };
  if (!r.ok)
    throw new ApiError(
      r.status,
      data.error ? tServer(data.error) : tr("Erreur {status}", { status: r.status }),
    );
  return data;
}

/** Upload with progress (XHR: fetch has no upload progress). */
export function upload<T>(path: string, blob: Blob, onProgress?: (f: number) => void): Promise<T> {
  return new Promise((ok, ko) => {
    const x = new XMLHttpRequest();
    x.open("POST", path);
    x.responseType = "json";
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () =>
      x.status >= 200 && x.status < 300
        ? ok(x.response as T)
        : ko(
            new ApiError(
              x.status,
              (x.response as { error?: string })?.error
                ? tServer((x.response as { error: string }).error)
                : tr("Erreur {status}", { status: x.status }),
            ),
          );
    x.onerror = () => ko(new ApiError(0, tr("Réseau indisponible")));
    x.send(blob);
  });
}

/** The lab's secret link key (?k=…), added to every lab request so it works without the admin password. */
export const labKey = () => new URLSearchParams(location.search).get("k") ?? "";
export const labUrl = (u: string) =>
  labKey() ? `${u}${u.includes("?") ? "&" : "?"}k=${encodeURIComponent(labKey())}` : u;

export const api = {
  labFiles: () => call<{ files: LabFile[] }>("GET", labUrl("/api/debug/logicx")),
  labDelete: (id: string) => call("DELETE", labUrl(`/api/debug/logicx/${id}`)),
  me: () => call<Me>("GET", "/api/me"),
  login: (password: string) => call<{ admin: boolean }>("POST", "/api/login", { password }),
  logout: () => call("POST", "/api/logout"),
  admin: (password: string) => call("POST", "/api/admin", { password }),
  authOptions: () => call<{ magicLink: boolean }>("GET", "/api/auth"),
  /** an admin link by e-mail: to the address of this admin name, or to this address if it is an admin's */
  adminLink: (b: { singerId?: string; email?: string }) =>
    call<{ ok: true; sentTo: string | null }>("POST", "/api/admin/link", b),
  redeemAdminLink: (token: string) => call("POST", "/api/admin/link/redeem", { token }),
  singers: () => call<{ singers: Singer[] }>("GET", "/api/singers"),
  pickSinger: (b: { id?: string; name?: string; password?: string }) =>
    call<{ singer: Singer }>("POST", "/api/me/singer", b),
  forgetSinger: () => call("DELETE", "/api/me/singer"),
  patchSinger: (id: string, b: { name?: string; color?: string; admin?: boolean }) =>
    call("PATCH", `/api/singers/${id}`, b),
  addSinger: (name: string, color?: string) =>
    call<{ singer: Singer }>("POST", "/api/singers", { name, color }),
  deleteSinger: (id: string) => call("DELETE", `/api/singers/${id}`),
  projects: () => call<{ projects: ProjectCard[] }>("GET", "/api/projects"),
  project: (id: string) => call<ProjectFull>("GET", `/api/projects/${id}`),
  createProject: (b: { title: string; sampleRate: number; frames: number; meta: Meta }) =>
    call<{ project: Project }>("POST", "/api/projects", b),
  patchProject: (
    id: string,
    b: { title?: string; frames?: number; meta?: Meta; archived?: boolean; sort?: number },
  ) => call<{ project: Project }>("PATCH", `/api/projects/${id}`, b),
  patchRef: (
    id: string,
    b: Partial<Pick<Ref, "name" | "kind" | "startFrame" | "gainDb" | "muted">> & { sort?: number },
  ) => call<{ ref: Ref }>("PATCH", `/api/refs/${id}`, b),
  deleteRef: (id: string) => call("DELETE", `/api/refs/${id}`),
  addTrack: (pid: string, piste: string, label = "") =>
    call<{ track: Track }>("POST", `/api/projects/${pid}/tracks`, { piste, label }),
  patchTrack: (id: string, b: { comp?: Comp; piste?: string }) =>
    call<{ track: Track }>("PATCH", `/api/tracks/${id}`, b),
  deleteTrack: (id: string) => call("DELETE", `/api/tracks/${id}`),
  patchTake: (id: string, b: { startFrame?: number; label?: string; archived?: boolean }) =>
    call<{ take: Take }>("PATCH", `/api/takes/${id}`, b),
  deleteTake: (id: string) => call("DELETE", `/api/takes/${id}`),
  revokeVersion: (id: string) => call<{ track: Track }>("DELETE", `/api/versions/${id}`),
  addTake: (
    trackId: string,
    wav: Blob,
    q: {
      startFrame: number;
      latencyMs?: number;
      source: string;
      label?: string;
      capture?: string;
      from?: string;
    },
    onProgress?: (f: number) => void,
  ) => {
    const p = new URLSearchParams({ startFrame: String(q.startFrame), source: q.source });
    if (q.capture) p.set("capture", q.capture);
    if (q.latencyMs !== undefined) p.set("latencyMs", q.latencyMs.toFixed(1));
    if (q.label) p.set("label", q.label);
    if (q.from) p.set("from", q.from);
    return upload<{ take: Take }>(`/api/tracks/${trackId}/takes?${p}`, wav, onProgress);
  },
  /** the voices changed since my last Logic download of the song (or since `after`, ms) */
  logicChanges: (pid: string, after?: number) =>
    call<{
      last: { id: string; at: number } | null;
      since: { id: string; at: number } | null;
      changed: { trackId: string; name: string; n: number; was: number | null }[];
    }>("GET", `/api/projects/${pid}/logic/changes${after ? `?after=${after}` : ""}`),
  /** validate the comp as it is: the server renders it from the takes (nothing big to upload) */
  setProcessed: (versionId: string, processed: boolean) =>
    call<{ track: Track }>("PATCH", `/api/versions/${versionId}`, { processed }),
  myMix: (pid: string) =>
    call<{
      lanes: Record<string, unknown>;
      master: Record<string, unknown>;
      updatedAt: number;
    } | null>("GET", `/api/projects/${pid}/mymix`),
  saveMyMix: (
    pid: string,
    b: { lanes: Record<string, unknown>; master: Record<string, unknown> },
  ) => call<{ updatedAt: number }>("PUT", `/api/projects/${pid}/mymix`, b),
  validateComp: (trackId: string, comp: Comp, note: string, processed = false) =>
    call<{ track: Track }>(
      "POST",
      `/api/tracks/${trackId}/versions?${new URLSearchParams({ note, render: "1", ...(processed ? { processed: "1" } : {}) })}`,
      {
        comp,
      },
    ),
  validate: (trackId: string, wav: Blob, note: string, onProgress?: (f: number) => void) =>
    upload<{ track: Track }>(
      `/api/tracks/${trackId}/versions?${new URLSearchParams({ note })}`,
      wav,
      onProgress,
    ),
};
