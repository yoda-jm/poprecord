/** A DPR-aware canvas showing [view.start, view.start + width·fpp) of the timeline, with click/drag in frames. */
import { useEffect, useLayoutEffect, useRef, useState } from "react";

export interface View {
  start: number;
  fpp: number;
}

interface Props {
  view: View;
  height: number;
  draw: (g: CanvasRenderingContext2D, w: number, h: number) => void;
  /** Anything the drawing depends on besides the view and size. */
  deps: unknown[];
  onClick?: (frame: number, e: PointerEvent) => void;
  /** Drag in progress (done = false) and finished (done = true). */
  onDrag?: (a: number, b: number, done: boolean, e: PointerEvent) => void;
  /** Right-click, or a long press on a touch screen. */
  onMenu?: (frame: number, e: { clientX: number; clientY: number }) => void;
  className?: string;
  title?: string;
}

export function TimeCanvas({
  view,
  height,
  draw,
  deps,
  onClick,
  onDrag,
  onMenu,
  className,
  title,
}: Props) {
  const ref = useRef<HTMLCanvasElement>(null);
  const [w, setW] = useState(0);
  useLayoutEffect(() => {
    const c = ref.current!;
    const ro = new ResizeObserver(() => setW(c.clientWidth));
    ro.observe(c);
    setW(c.clientWidth);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    const c = ref.current;
    if (!c || !w) return;
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(w * dpr);
    const H = Math.round(height * dpr);
    if (c.width !== W) c.width = W;
    if (c.height !== H) c.height = H;
    const g = c.getContext("2d")!;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, height);
    draw(g, w, height);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [w, height, view.start, view.fpp, ...deps]);

  // listeners attached once; the latest view and callbacks are read through a ref, so a re-render
  // during a drag (the selection grows) does not lose the drag
  const live = useRef({ view, onClick, onDrag, onMenu });
  live.current = { view, onClick, onDrag, onMenu };
  useEffect(() => {
    const c = ref.current!;
    let down: { x: number; f: number; id: number } | null = null;
    let moved = false;
    let press = 0;
    let pressed = false;
    const frameAt = (e: PointerEvent) => {
      const v = live.current.view;
      return v.start + (e.clientX - c.getBoundingClientRect().left) * v.fpp;
    };
    const pd = (e: PointerEvent) => {
      if (e.button !== 0) return;
      down = { x: e.clientX, f: frameAt(e), id: e.pointerId };
      moved = false;
      pressed = false;
      c.setPointerCapture(e.pointerId);
      // long press on a touch screen = right-click (iOS fires no contextmenu event)
      clearTimeout(press);
      if (e.pointerType === "touch" && live.current.onMenu) {
        const at = { clientX: e.clientX, clientY: e.clientY, f: down.f };
        press = window.setTimeout(() => {
          if (!down || moved) return;
          pressed = true;
          live.current.onMenu?.(at.f, at);
        }, 550);
      }
    };
    const pm = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      if (!moved && Math.abs(e.clientX - down.x) < 4) return;
      moved = true;
      clearTimeout(press);
      live.current.onDrag?.(down.f, frameAt(e), false, e);
    };
    const pu = (e: PointerEvent) => {
      if (!down || e.pointerId !== down.id) return;
      clearTimeout(press);
      const a = down.f;
      down = null;
      if (pressed) return; // the long press opened a menu
      if (moved && live.current.onDrag) live.current.onDrag(a, frameAt(e), true, e);
      else live.current.onClick?.(a, e);
    };
    const cm = (e: MouseEvent) => {
      if (!live.current.onMenu) return;
      e.preventDefault();
      if (pressed) return; // already opened by the long press
      live.current.onMenu(frameAt(e as PointerEvent), e);
    };
    c.addEventListener("contextmenu", cm);
    c.addEventListener("pointerdown", pd);
    c.addEventListener("pointermove", pm);
    c.addEventListener("pointerup", pu);
    c.addEventListener("pointercancel", pu);
    return () => {
      c.removeEventListener("contextmenu", cm);
      c.removeEventListener("pointerdown", pd);
      c.removeEventListener("pointermove", pm);
      c.removeEventListener("pointerup", pu);
      c.removeEventListener("pointercancel", pu);
    };
  }, []);

  return (
    <canvas
      ref={ref}
      className={className}
      style={{ height, width: "100%", display: "block", touchAction: "pan-y" }}
      title={title}
    />
  );
}

export function fmtTime(frames: number, rate: number): string {
  const s = Math.max(0, frames / rate);
  const m = Math.floor(s / 60);
  return `${m}:${(s - m * 60).toFixed(1).padStart(4, "0")}`;
}
