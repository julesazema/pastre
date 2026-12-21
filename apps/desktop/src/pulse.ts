// The "working" marks (status dots, tab icons, the phone's avatars) dim and come back:
// one class on the page, switched twice a second, rather than a CSS animation. Without
// GPU compositing (a VM, the NVIDIA workaround) WebKit repaints the window for every
// frame of an animation, close to a whole core for a few dots; this is two repaints a second.

const WORKING = ".status-dot.working, .tab.status-working .tab-agent, .m-avatar.working, .m-avatar.starting";

export function startPulse() {
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  const root = document.documentElement;
  let timer = 0;
  const tick = () => {
    const dim = !root.classList.contains("pulse-dim") && document.querySelector(WORKING) !== null;
    root.classList.toggle("pulse-dim", dim);
  };
  const onVisibility = () => {
    window.clearInterval(timer);
    root.classList.remove("pulse-dim");
    if (document.visibilityState === "visible") timer = window.setInterval(tick, 600);
  };
  document.addEventListener("visibilitychange", onVisibility);
  onVisibility();
}
