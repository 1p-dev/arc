/**
 * The UI's own version for the Runtime page's Versions: the build's `VITE_APP_VERSION`, or on a dev build the time
 * the UI was built or loaded as M.D.HHMM. Moved from `pages/Settings.tsx` with the page.
 */
export const UI_VERSION = (() => {
  const v = import.meta.env.VITE_APP_VERSION;
  if (v && v !== "0.0.0") return v;
  const now = new Date();
  const mo = now.getMonth() + 1;
  const dd = now.getDate();
  const hh = String(now.getHours()).padStart(2, "0");
  const mm = String(now.getMinutes()).padStart(2, "0");
  return `${mo}.${dd}.${hh}${mm}`;
})();
