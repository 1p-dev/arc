/**
 * The read page's file panel: the copy's files open in tabs beside the chat,
 * as the app's own panel opens them, and full screen on a phone (Frank,
 * 2026-11-16: "in some kind of tab preview (maybe like our normal one?)").
 *
 * Any link the page marks with `data-file` (the Files list, a message's
 * attachment, a `workspace://` link in a reply to a file the copy offers)
 * opens that file's preview from this route (`/p/<id>`), parsed in an inert
 * document and its `.preview` part shown in the panel: the same escaping,
 * Markdown and inert rendering as the preview page, which stays the link's
 * target with no script, or with a modifier key. A file the operator stopped
 * sharing says so. Escape or Close closes the panel and gives focus back.
 *
 * A PDF's preview frames the browser's own viewer (`pdf.ts`). A browser that
 * says it shows no PDF in a page (`navigator.pdfViewerEnabled` false, as on
 * Android) gets a line instead of the frame, beside the preview's Open in a
 * new tab and Download; a phone's Safari, which says it can, gets the frame
 * full screen in the panel, with the same two links above it. A Live update
 * whose PDF bytes did not change keeps the viewer, and the reader's place.
 *
 * A part of the page's one script (`page-script.ts`), run before the follow
 * part, in the same scope: it reads `doc` and `page`, and gives the follow
 * part `viewerChanged` to call after the page took in an update.
 */

export const READONLY_VIEWER_PART = `
const viewer = doc.createElement("aside");
viewer.className = "viewer";
viewer.hidden = true;
viewer.setAttribute("aria-label", "Files");
const vbar = doc.createElement("div");
vbar.className = "viewer-bar";
const vtabs = doc.createElement("div");
vtabs.className = "viewer-tabs";
vtabs.setAttribute("role", "tablist");
const vclose = doc.createElement("button");
vclose.type = "button";
vclose.className = "viewer-close";
vclose.setAttribute("aria-label", "Close");
vclose.textContent = "\\u00d7";
const vbody = doc.createElement("div");
vbody.className = "viewer-body";
vbody.setAttribute("role", "tabpanel");
vbar.append(vtabs, vclose);
viewer.append(vbar, vbody);
doc.body.append(viewer);
const base = location.pathname.replace(/\\/$/, "");
const tabs = new Map();
let current = null, opener = null;
const note = (words) => {
  const line = doc.createElement("p");
  line.className = "empty";
  line.textContent = words;
  vbody.replaceChildren(line);
};
const load = async (id, keep) => {
  const top = keep ? vbody.scrollTop : 0;
  if (!keep) note("Opening\\u2026");
  let words = "This file could not be opened. Try again in a moment.", gone = false;
  try {
    const res = await fetch(base + "/p/" + id, { cache: "no-store", credentials: "same-origin", redirect: "manual" });
    if (current !== id) return;
    if (res.status === 200) {
      const got = new DOMParser().parseFromString(await res.text(), "text/html").querySelector("main .preview");
      if (current !== id) return;
      if (got) {
        const pdf = got.querySelector(".pdf"), shown = vbody.querySelector(".pdf");
        if (keep && pdf && shown && pdf.dataset.version === shown.dataset.version) return;
        if (pdf && navigator.pdfViewerEnabled === false) {
          const line = got.ownerDocument.createElement("p");
          line.className = "empty";
          line.textContent = "This browser cannot show a PDF here. Open it in a new tab or download it.";
          pdf.replaceWith(line);
        }
        vbody.replaceChildren(doc.importNode(got, true));
        vbody.scrollTop = top;
        return;
      }
    } else if (res.status === 404) {
      words = "This file is no longer shared.";
      gone = true;
    }
  } catch (e) {}
  // A Live update that could not be read leaves what is shown; a file that stopped being shared says so.
  if (current === id && (!keep || gone)) note(words);
};
const select = (id) => {
  current = id;
  for (const [key, entry] of tabs) {
    entry.setAttribute("aria-selected", String(key === id));
    entry.tabIndex = key === id ? 0 : -1;
  }
  load(id, false);
};
const show = (on) => {
  viewer.hidden = !on;
  doc.body.classList.toggle("viewing", on);
  if (on) requestAnimationFrame(() => viewer.classList.add("on"));
  else viewer.classList.remove("on");
};
const closeAll = () => {
  for (const entry of tabs.values()) entry.remove();
  tabs.clear();
  current = null;
  vbody.replaceChildren();
  show(false);
  if (opener && opener.isConnected) opener.focus();
  opener = null;
};
const closeTab = (id) => {
  const entry = tabs.get(id);
  if (!entry) return;
  entry.remove();
  tabs.delete(id);
  if (tabs.size === 0) return closeAll();
  if (current === id) {
    const next = [...tabs.keys()].pop();
    select(next);
    tabs.get(next).focus();
  }
};
const openFile = (id, name, from) => {
  if (!tabs.has(id)) {
    const tab = doc.createElement("button");
    tab.type = "button";
    tab.className = "viewer-tab";
    tab.setAttribute("role", "tab");
    tab.dataset.file = id;
    const label = doc.createElement("span");
    label.textContent = name;
    const shut = doc.createElement("span");
    shut.className = "x";
    shut.setAttribute("aria-hidden", "true");
    shut.textContent = "\\u00d7";
    tab.append(label, shut);
    tab.setAttribute("aria-label", name + ". Arrow keys move between files; Delete closes it.");
    tab.addEventListener("click", (event) => (event.target === shut ? closeTab(id) : select(id)));
    tab.addEventListener("keydown", (event) => {
      if (event.key === "Delete" || event.key === "Backspace") return closeTab(id);
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      const ids = [...tabs.keys()];
      const next = ids[(ids.indexOf(id) + (event.key === "ArrowRight" ? 1 : ids.length - 1)) % ids.length];
      event.preventDefault();
      select(next);
      tabs.get(next).focus();
    });
    vtabs.append(tab);
    tabs.set(id, tab);
  }
  if (viewer.hidden) {
    opener = from || null;
    show(true);
  }
  select(id);
  tabs.get(id).focus();
};
const viewerChanged = () => {
  if (current) load(current, true);
};
vclose.addEventListener("click", closeAll);
doc.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !viewer.hidden) closeAll();
});
doc.addEventListener("click", (event) => {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = event.target instanceof Element ? event.target.closest("a[data-file]") : null;
  if (!link || !page.contains(link)) return;
  event.preventDefault();
  const first = link.firstChild;
  const name = (link.classList.contains("file") && first ? first.textContent : link.textContent) || "File";
  openFile(link.dataset.file, name.trim(), link);
});
`;
