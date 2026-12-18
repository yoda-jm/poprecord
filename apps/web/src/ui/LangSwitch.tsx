import { lang, setLang, tr } from "../i18n";

/** FR / EN switch (kept on this device; reloads the page). */
export function LangSwitch({ className = "" }: { className?: string }) {
  return (
    <button
      type="button"
      className={`lang-switch ${className}`}
      title={tr("Changer de langue")}
      aria-label={tr("Changer de langue")}
      onClick={() => setLang(lang === "fr" ? "en" : "fr")}
    >
      {lang === "fr" ? "EN" : "FR"}
    </button>
  );
}
