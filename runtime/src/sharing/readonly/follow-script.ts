/**
 * The one script a Live page carries: it follows the chat in place, so a
 * reader keeps their place (Frank, 2026-11-16: "the browser should scroll
 * down when it receives new text").
 *
 * Every `READONLY_LIVE_POLL_MS` it asks the page's own address again with the
 * version the page was drawn at (`If-None-Match`): an unchanged copy is a 304
 * with no body, a changed one is the page as the route draws it, escaped and
 * sanitised there, parsed in an inert document and swapped in element by
 * element (only what changed is replaced, so a message already read is never
 * drawn again under the reader; a part that appears or goes, such as the files
 * list, is inserted or removed without redrawing what follows it).
 * A reader at or near the bottom is taken to the newest message; one who
 * scrolled up stays put and is offered "New messages ↓". The page stops
 * following, and says so, when its link stops working (ended, expired, New
 * link) or a signed-in reader's session runs out, and when the copy is made a
 * Copy. A hidden tab asks nothing until it is shown again.
 *
 * Fixed text, never built per page, so the page's CSP allows exactly it by its
 * hash and no other script; the page is inert without it (a `<noscript>` meta
 * refresh stands in). It reads nothing from the page but its own markup.
 */

import { createHash } from "node:crypto";
import { READONLY_LIVE_POLL_MS } from "./types.js";

/** How close to the bottom, in CSS pixels, counts as reading the newest message. */
export const READONLY_FOLLOW_NEAR_PX = 80;
/** The longest wait between asks after failures (a 429, a 5xx, the network). */
const MAX_BACKOFF_MS = 60_000;

export const READONLY_FOLLOW_SCRIPT = `(() => {
"use strict";
const POLL = ${READONLY_LIVE_POLL_MS}, MAX = ${MAX_BACKOFF_MS}, NEAR = ${READONLY_FOLLOW_NEAR_PX};
const doc = document, root = doc.scrollingElement || doc.documentElement;
const page = doc.querySelector("main.page[data-live]");
if (!page) return;
const thread = () => page.querySelector(".thread");
const chat = page.dataset.live === "thread";
const served = new WeakMap();
const remember = (el) => { for (const child of el.children) served.set(child, child.outerHTML); };
remember(page);
if (thread()) remember(thread());
let version = page.dataset.version || "";
let delay = POLL, timer = 0, busy = false, stopped = false, following = chat, lastTop = root.scrollTop;
const reduce = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
const near = () => root.scrollHeight - root.clientHeight - root.scrollTop <= NEAR;
const toEnd = (smooth) => root.scrollTo({ top: root.scrollHeight, behavior: smooth && !reduce() ? "smooth" : "auto" });
const bar = doc.createElement("div");
bar.className = "follow";
bar.setAttribute("aria-live", "polite");
const pill = doc.createElement("button");
pill.type = "button";
pill.className = "pill";
pill.textContent = "New messages \\u2193";
const note = doc.createElement("p");
note.className = "note";
note.hidden = true;
bar.append(pill, note);
doc.body.append(bar);
const showPill = (on) => { pill.classList.toggle("on", on); pill.tabIndex = on ? 0 : -1; };
showPill(false);
pill.addEventListener("click", () => { following = true; showPill(false); toEnd(true); });
addEventListener("scroll", () => {
  const top = root.scrollTop;
  if (near()) { following = chat; showPill(false); }
  else if (top < lastTop) following = false;
  lastTop = top;
}, { passive: true });
if (chat && typeof ResizeObserver === "function") {
  new ResizeObserver(() => { if (following) toEnd(false); }).observe(page);
}
const key = (el) => el.tagName + "." + el.className;
const sync = (into, from) => {
  const have = into.children, want = from.children;
  for (let i = 0; i < want.length; i++) {
    const next = want[i], html = next.outerHTML;
    let held = have[i];
    if (held && key(held) !== key(next)) {
      let later = held.nextElementSibling;
      while (later && key(later) !== key(next)) later = later.nextElementSibling;
      if (later) {
        while (have[i] !== later) have[i].remove();
        held = later;
      } else {
        const fresh = doc.importNode(next, true);
        served.set(fresh, html);
        if (fresh.classList.contains("thread")) remember(fresh);
        into.insertBefore(fresh, held);
        continue;
      }
    }
    if (held && served.get(held) === html) continue;
    if (held && held.classList.contains("thread") && next.classList.contains("thread")) {
      sync(held, next);
      served.set(held, html);
      continue;
    }
    const fresh = doc.importNode(next, true);
    served.set(fresh, html);
    if (fresh.classList.contains("thread")) remember(fresh);
    if (held) held.replaceWith(fresh); else into.append(fresh);
  }
  while (have.length > want.length) have[want.length].remove();
};
const stop = (words) => {
  stopped = true;
  clearTimeout(timer);
  showPill(false);
  if (words) {
    note.textContent = words;
    note.hidden = false;
    const line = page.querySelector(".meta.live");
    if (line) line.textContent = words;
  }
};
const schedule = (ms) => {
  clearTimeout(timer);
  if (!stopped && !doc.hidden) timer = setTimeout(ask, ms);
};
const apply = (next) => {
  const list = thread(), count = list ? list.children.length : 0;
  const last = list && list.lastElementChild ? served.get(list.lastElementChild) : null;
  const atEnd = following || near();
  sync(page, next);
  version = next.dataset.version || "";
  const after = thread();
  const grew = !!after && (after.children.length > count || (after.lastElementChild ? served.get(after.lastElementChild) : null) !== last);
  if (chat && grew) {
    if (atEnd) { following = true; toEnd(false); } else showPill(true);
  }
  if (!next.hasAttribute("data-live")) stop("");
};
async function ask() {
  if (busy || stopped) return;
  busy = true;
  let res = null;
  try {
    res = await fetch(location.pathname, { headers: { "If-None-Match": '"' + version + '"' }, cache: "no-store", credentials: "same-origin", redirect: "manual" });
    if (res.status === 200) {
      const next = new DOMParser().parseFromString(await res.text(), "text/html").querySelector("main.page");
      if (next) apply(next);
    }
  } catch (e) { res = null; }
  busy = false;
  if (stopped) return;
  if (res && res.status === 404) return stop("This link no longer works, so this page has stopped updating.");
  if (res && (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400 && res.status !== 304))) return stop("This page has stopped updating. Reload it to sign in again.");
  if (res && (res.status === 200 || res.status === 304)) delay = POLL;
  else {
    const wait = res ? Number(res.headers.get("Retry-After")) * 1000 : 0;
    delay = Math.min(MAX, Math.max(delay * 2, wait || 0));
  }
  schedule(delay);
}
doc.addEventListener("visibilitychange", () => {
  if (doc.hidden) clearTimeout(timer);
  else if (!stopped) { clearTimeout(timer); ask(); }
});
if (chat) toEnd(false);
schedule(POLL);
})();`;

/** The CSP source that allows exactly this script. */
export const READONLY_FOLLOW_SCRIPT_HASH = `'sha256-${createHash("sha256").update(READONLY_FOLLOW_SCRIPT).digest("base64")}'`;
