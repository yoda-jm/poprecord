/**
 * Pop-up menus: right-click (or long press) on the timeline, and the "⋯" buttons. Drawn over the page
 * (portal, fixed position) and kept inside the window, so a menu near the bottom opens upwards instead of
 * being cut off by the lanes.
 */
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type MenuItem =
  | {
      label: string;
      onClick?: () => void;
      href?: string;
      download?: boolean | string;
      disabled?: boolean;
      danger?: boolean;
      hint?: string;
      checked?: boolean;
    }
  | { title: string }
  | { sep: true }
  | { node: ReactNode };

export interface MenuState {
  /** where the pointer was, or the button the menu belongs to */
  x: number;
  y: number;
  anchor?: DOMRect;
  items: MenuItem[];
}

export function Menu({ m, onClose }: { m: MenuState; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const W = window.innerWidth;
    const H = window.innerHeight;
    let left = m.anchor ? m.anchor.left : m.x;
    let top = m.anchor ? m.anchor.bottom + 4 : m.y;
    if (top + h > H - 8) top = m.anchor ? m.anchor.top - h - 4 : m.y - h; // no room below: open upwards
    if (left + w > W - 8) left = (m.anchor ? m.anchor.right : m.x) - w;
    setPos({
      left: Math.max(8, Math.min(left, W - w - 8)),
      top: Math.max(8, Math.min(top, H - h - 8)),
    });
  }, [m]);
  useLayoutEffect(() => {
    const down = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const scroll = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) onClose();
    };
    // a new right-click elsewhere opens its own menu; this one just goes
    window.addEventListener("pointerdown", down, true);
    window.addEventListener("keydown", key, true);
    window.addEventListener("scroll", scroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("pointerdown", down, true);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("scroll", scroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose]);

  return createPortal(
    <div
      ref={ref}
      className="ctx-menu card"
      role="menu"
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {m.items.map((it, i) => {
        if ("sep" in it) return <hr key={i} />;
        if ("title" in it)
          return (
            <div key={i} className="ctx-title">
              {it.title}
            </div>
          );
        if ("node" in it)
          return (
            <div key={i} className="ctx-node">
              {it.node}
            </div>
          );
        const cls = `ctx-item ${it.danger ? "danger" : ""}`;
        const body = (
          <>
            <span className="ctx-check">
              {it.checked === undefined ? "" : it.checked ? "✓" : ""}
            </span>
            <span className="ctx-label">{it.label}</span>
            {it.hint && <span className="ctx-hint">{it.hint}</span>}
          </>
        );
        if (it.href && !it.disabled)
          return (
            <a
              key={i}
              role="menuitem"
              className={cls}
              href={it.href}
              download={it.download === true ? "" : it.download || undefined}
              onClick={() => onClose()}
            >
              {body}
            </a>
          );
        return (
          <button
            key={i}
            role="menuitem"
            className={cls}
            disabled={it.disabled}
            onClick={() => {
              onClose();
              it.onClick?.();
            }}
          >
            {body}
          </button>
        );
      })}
    </div>,
    document.body,
  );
}
