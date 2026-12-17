/** A small message at the bottom of the screen for a few seconds (e.g. "Micro retrouvé"). */
export function toast(text: string, ms = 4000): void {
  const el = document.createElement("div");
  el.className = "toast";
  el.setAttribute("role", "status");
  el.textContent = text;
  document.body.appendChild(el);
  requestAnimationFrame(() => el.classList.add("on"));
  setTimeout(() => {
    el.classList.remove("on");
    setTimeout(() => el.remove(), 400);
  }, ms);
}
