/**
 * The read page's one script: the file panel (`viewer-script.ts`) on every
 * page, and on a Live page the follow (`follow-script.ts`), in one scope.
 *
 * Fixed text, never built per page, so the page's CSP allows exactly it by its
 * hash and no other script, and placed after `<main>` so content the follow
 * swaps in can never carry it. It reads nothing from the page but its own
 * markup, and asks nothing but this route's own addresses.
 */

import { createHash } from "node:crypto";
import { READONLY_FOLLOW_PART } from "./follow-script.js";
import { READONLY_VIEWER_PART } from "./viewer-script.js";

export const READONLY_PAGE_SCRIPT = `(() => {
"use strict";
const doc = document;
const page = doc.querySelector("main.page");
if (!page) return;
${READONLY_VIEWER_PART}
if (page.dataset.live) {
${READONLY_FOLLOW_PART}
}
})();`;

/** The CSP source that allows exactly this script. */
export const READONLY_PAGE_SCRIPT_HASH = `'sha256-${createHash("sha256").update(READONLY_PAGE_SCRIPT).digest("base64")}'`;
