/** Per-device preferences (localStorage). */
export interface Prefs {
  micId: string;
  /** Name of the chosen mic: finds it again when the browser renews its ids. */
  micLabel: string;
  /** Seconds of song before the recording point. */
  prerollS: number;
  /** Count-in clicks before the recording point (projects with a tempo). */
  countIn: boolean;
  /** The voice's first note (piano) before the count-in. */
  noteCue: boolean;
  /** Listening effects on (off = bypassed, lighter for slow computers). */
  effects: boolean;
}

const KEY = "poprecord.prefs.v1";
const DEFAULTS: Prefs = {
  micId: "",
  micLabel: "",
  prerollS: 2,
  countIn: true,
  noteCue: true,
  effects: true,
};

export function loadPrefs(): Prefs {
  try {
    return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Prefs>) };
  } catch {
    return { ...DEFAULTS };
  }
}
export function savePrefs(p: Prefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(p));
  } catch {
    /* storage unavailable */
  }
}

export function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
export function saveJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* storage unavailable */
  }
}
