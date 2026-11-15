/**
 * Send focus to a section's heading once the read that removed a row has been
 * drawn, or to the open tab when the section went with it (the last request
 * answered, the last link ended).
 */
export function refocusSection(headingId: string) {
  const go = () => {
    const target =
      document.getElementById(headingId) ?? document.querySelector<HTMLElement>("[data-sharing-tab]");
    if (!target) return;
    target.tabIndex = -1;
    target.focus();
  };
  if (typeof window.requestAnimationFrame === "function") window.requestAnimationFrame(go);
  else go();
}
