/**
 * Interface language. French is the source: every text is written in French in the code and goes
 * through t(), which looks it up in the English dictionary (en.ts) when the language is English.
 *
 *   tr("Prise {n} enregistrée", { n: 3 })
 *
 * The language is the one picked in the app (kept on the device), else the browser's (French for
 * fr-*, English otherwise). Changing it reloads the page. `npm run i18n:check` lists the texts
 * that have no English yet.
 */
import { EN } from "./en";

export type Lang = "fr" | "en";
const KEY = "poprecord.lang";

function initial(): Lang {
  try {
    const s = localStorage.getItem(KEY);
    if (s === "fr" || s === "en") return s;
  } catch {
    /* no storage */
  }
  return (navigator.language || "").toLowerCase().startsWith("fr") ? "fr" : "en";
}

export const lang: Lang = initial();
/** BCP 47 tag for dates and numbers */
export const locale = lang === "fr" ? "fr-FR" : "en-GB";
document.documentElement.lang = lang;

export function setLang(l: Lang): void {
  try {
    localStorage.setItem(KEY, l);
  } catch {
    /* no storage */
  }
  location.reload();
}

const missing = new Set<string>();
function fill(s: string, vars?: Record<string, string | number>): string {
  return vars ? s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m)) : s;
}

/** The text in the interface language; `{name}` placeholders are filled from `vars`. */
export function tr(fr: string, vars?: Record<string, string | number>): string {
  if (lang === "fr") return fill(fr, vars);
  const en = EN[fr];
  if (en === undefined && !missing.has(fr)) {
    missing.add(fr);
    console.debug("i18n: no English for", JSON.stringify(fr));
  }
  return fill(en ?? fr, vars);
}

/** Server messages (always French): translated when known, also with variable parts. */
export function tServer(msg: string): string {
  if (lang === "fr") return msg;
  if (EN[msg] !== undefined) return EN[msg]!;
  for (const [re, en] of SERVER_PATTERNS) {
    const m = re.exec(msg);
    if (m) return en.replace(/\$(\d)/g, (_x, i: string) => m[Number(i)] ?? "");
  }
  return msg;
}
const SERVER_PATTERNS: [RegExp, string][] = [[/^Erreur (\d+)$/, "Error $1"]];
