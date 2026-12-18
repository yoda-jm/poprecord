import { useId, useRef, useState } from "react";
import { lang, setLang, tr, type Lang } from "../i18n";
import { Menu, type MenuState } from "./Menu";

/** The languages, each named in its own language. */
const LANGS: { id: Lang; name: string; short: string }[] = [
  { id: "fr", name: "Français", short: "FR" },
  { id: "en", name: "English", short: "EN" },
];

/** A small flag drawn in SVG (emoji flags do not show on Windows). */
export function Flag({ id }: { id: Lang }) {
  const clip = useId();
  return (
    <svg className="flag" viewBox="0 0 60 40" preserveAspectRatio="xMidYMid slice" aria-hidden>
      {id === "fr" ? (
        <>
          <rect width="20" height="40" fill="#0055a4" />
          <rect x="20" width="20" height="40" fill="#fff" />
          <rect x="40" width="20" height="40" fill="#ef4135" />
        </>
      ) : (
        <g transform="translate(0 5)">
          <clipPath id={clip}>
            <path d="M30,15 h30 v15 z v15 h-30 z h-30 v-15 z v-15 h30 z" />
          </clipPath>
          <rect y="-5" width="60" height="40" fill="#012169" />
          <path d="M0,0 L60,30 M60,0 L0,30" stroke="#fff" strokeWidth="6" />
          <path
            d="M0,0 L60,30 M60,0 L0,30"
            clipPath={`url(#${clip})`}
            stroke="#c8102e"
            strokeWidth="4"
          />
          <path d="M30,-5 v40 M0,15 h60" stroke="#fff" strokeWidth="10" />
          <path d="M30,-5 v40 M0,15 h60" stroke="#c8102e" strokeWidth="6" />
        </g>
      )}
    </svg>
  );
}

/** Language drop-down: the current language with its flag; the choice is kept on this device. */
export function LangSwitch({ className = "" }: { className?: string }) {
  const btn = useRef<HTMLButtonElement>(null);
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closedAt = useRef(0); // a click on the button while open closes the menu, not reopens it
  const close = () => {
    closedAt.current = performance.now();
    setMenu(null);
  };
  const cur = LANGS.find((l) => l.id === lang) ?? LANGS[0]!;
  return (
    <>
      <button
        ref={btn}
        type="button"
        className={`who lang-switch ${className}`}
        title={tr("Langue")}
        aria-label={`${tr("Langue")} : ${cur.name}`}
        aria-haspopup="menu"
        aria-expanded={!!menu}
        onClick={() => {
          if (menu || performance.now() - closedAt.current < 300) return close();
          const r = btn.current!.getBoundingClientRect();
          setMenu({
            x: r.left,
            y: r.bottom,
            anchor: r,
            items: [
              { title: tr("Langue") },
              ...LANGS.map((l) => ({
                node: (
                  <button
                    type="button"
                    className="ctx-item lang-item"
                    aria-current={l.id === lang ? "true" : undefined}
                    onClick={() => {
                      close();
                      if (l.id !== lang) setLang(l.id);
                    }}
                  >
                    <span className="ctx-check">{l.id === lang ? "✓" : ""}</span>
                    <Flag id={l.id} />
                    <span className="ctx-label">{l.name}</span>
                  </button>
                ),
              })),
            ],
          });
        }}
      >
        <Flag id={cur.id} />
        <span className="nav-label">{cur.short}</span> ▾
      </button>
      {menu && <Menu m={menu} onClose={close} />}
    </>
  );
}
