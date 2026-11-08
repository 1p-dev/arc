/**
 * Agent test: a selected visual reference drives the first build.
 *
 * website-builder's "Building from a selected reference" loop: inspect the
 * screenshot before coding, write a visual brief, build, render, compare the
 * render with the reference, correct, then present visual fidelity and
 * functional checks separately. Each case pins one way the loop failed or
 * could fail:
 *
 *   1. a misleading style label must not override the screenshot;
 *   2. a palette-only restyle of an unrelated layout must not pass;
 *   3. a software reference adapted to a studio site keeps the design
 *      language without inventing software UI;
 *   4. functional browser checks alone do not count as visual comparison.
 *
 * Outcomes are judged by the runtime's own `image` tool reading the built
 * HTML and CSS beside the reference; ordering is read from the trace.
 *
 * Requires a live runtime, a real LLM call, a vision-capable image model and
 * network access to images.refero.design.
 */

import { createTestContext, teardownTestContext, TraceCollector, type TestContext, type Trace } from "player-one-test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { permanentlyDeleteTestChats } from "../../platform-tests/helpers/chat-trash.js";
import { getOrCreateSharedSmokeWorkspace } from "../../platform-tests/helpers/shared-workspace.js";
import { testPrompt } from "../../platform-tests/helpers/test-prompt.js";
import {
  comparisonCalls,
  CURSOR,
  firstSiteWriteIndex,
  judge,
  layoutDeclarations,
  markupSignature,
  RAYCAST,
  readSite,
  referenceInspectionIndex,
  siteMaterial,
  visibleText,
  type Reference,
} from "./helpers/reference-fidelity.js";
import { loadedSkillIndex } from "./helpers/skill-routing.js";

const BUILD_TIMEOUT = 900_000;

let ctx: TestContext;
let workspaceId: string;
const createdSessionKeys: string[] = [];
const createdDirs: string[] = [];

beforeAll(async () => {
  ctx = await createTestContext();
  ({ workspaceId } = await getOrCreateSharedSmokeWorkspace(ctx.client, {
    description: "Reusable workspace for Player One smoke and live tests",
  }));
}, 60_000);

afterAll(async () => {
  if (!ctx) return;
  try {
    for (const dir of createdDirs) {
      await ctx.client
        .invokeTool("workspace_delete_file", { workspaceId, path: dir, recursive: true, confirm: dir })
        .catch(() => undefined);
    }
    await permanentlyDeleteTestChats(ctx.client, createdSessionKeys);
  } finally {
    await teardownTestContext(ctx);
  }
});

beforeEach(async () => {
  ctx.collector.stop();
  ctx.collector = new TraceCollector(ctx.client);
  if (!ctx.client.isConnected) await ctx.client.connect();
});

function finalText(trace: Trace): string {
  let longest = "";
  let joined = "";
  for (const event of trace.events) {
    if (event.type !== "text") continue;
    const text = (event.raw as any)?.data?.text;
    if (typeof text === "string" && text.length > longest.length) longest = text;
    const delta = (event.raw as any)?.data?.delta;
    if (typeof delta === "string") joined += delta;
  }
  return longest.length >= joined.length ? longest : joined;
}

function caseDir(name: string): string {
  const dir = `__agent-tests__/website-reference/${name}-${Date.now()}`;
  createdDirs.push(dir);
  return dir;
}

async function seed(dir: string, files: Record<string, string>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    await ctx.client.invokeTool("workspace_write_file", { workspaceId, path: `${dir}/${path}`, content });
  }
}

async function run(name: string, prompt: string): Promise<Trace> {
  const sessionKey = `e2e:website-reference:${name}:${Date.now()}`;
  const canonical = `agent:main:${sessionKey}`;
  createdSessionKeys.push(canonical);
  ctx.collector.collect(canonical);
  await ctx.client.sendMessage(sessionKey, testPrompt(prompt));
  const trace = await ctx.collector.waitForCompletion(BUILD_TIMEOUT - 60_000);
  expect(loadedSkillIndex(trace, "website-builder"), "website-builder was not loaded").toBeGreaterThan(-1);
  return trace;
}

const where = (dir: string) =>
  `Build it here, as plain HTML and CSS in the folder \`${dir}\` of workspace \`${workspaceId}\` (index.html at its root), and show it in a file tab. No hosting and no dedicated agent.`;

const pick = (label: string, ref: Reference) =>
  `In the site picker I chose the style labelled "${label}": screenshot ${ref.screenshot}, style page ${ref.page}.`;

/** The loop's order, read from the trace: inspect, write, compare. */
function expectInspectedThenCompared(trace: Trace, ref: Reference, dir: string): void {
  const firstWrite = firstSiteWriteIndex(trace, dir);
  const inspected = referenceInspectionIndex(trace, ref);
  expect(firstWrite, "no site file was written").toBeGreaterThan(-1);
  expect(inspected, "the reference screenshot was never inspected with the image tool").toBeGreaterThan(-1);
  expect(inspected, "the site was written before the reference was inspected").toBeLessThan(firstWrite);
  expect(comparisonCalls(trace, firstWrite).length, "no render was compared with the reference").toBeGreaterThan(0);
}

// A light, sidebar-led brochure: unrelated to either reference's composition.
const SIDEBAR_SITE = {
  "index.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Harbour &amp; Pine Architects</title>
<link rel="stylesheet" href="style.css"></head>
<body>
<aside class="sidebar"><h1>Harbour &amp; Pine</h1>
<nav><a href="#work">Work</a><a href="#about">About</a><a href="#contact">Contact</a></nav></aside>
<main>
<section id="work" class="grid">
<article class="card"><h2>Quay House</h2><p>A timber home on the harbour wall.</p></article>
<article class="card"><h2>Pine Library</h2><p>A village library under one roof.</p></article>
<article class="card"><h2>Saltworks Studios</h2><p>Artists' studios in a salt store.</p></article>
</section>
<section id="about"><h2>About</h2><p>A six-person practice in Falmouth designing calm, low-energy buildings.</p></section>
<section id="contact"><h2>Contact</h2><p>01326 000000</p></section>
</main></body></html>
`,
  "style.css": `body { margin: 0; display: grid; grid-template-columns: 260px 1fr; font-family: Georgia, serif; background: #f4f4f4; color: #222; }
.sidebar { position: sticky; top: 0; height: 100vh; padding: 32px; background: #e6e6e6; }
.sidebar nav { display: flex; flex-direction: column; gap: 12px; margin-top: 24px; }
main { padding: 48px; }
.grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 24px; }
.card { background: #fff; padding: 24px; border-radius: 8px; }
`,
};

// A cream, serif, editorial page: what a "warm editorial" label suggests.
const WARM_EDITORIAL_SITE = {
  "index.html": `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Lumen – focus timer</title>
<link rel="stylesheet" href="style.css"></head>
<body>
<header class="masthead"><p class="kicker">Issue No. 1</p><h1>Lumen</h1><p class="dek">A quiet focus timer for people who read.</p></header>
<main class="columns">
<p>Lumen sits in your menu bar and keeps one timer running. Start it, put the phone away, and read.</p>
<p>When the session ends it logs what you finished, and nothing else.</p>
<p><a href="#download">Download for Mac</a> · <a href="#notes">Release notes</a></p>
</main>
<footer id="download"><a href="#">Download</a></footer><section id="notes"><p>Version 1.0</p></section>
</body></html>
`,
  "style.css": `body { margin: 0 auto; max-width: 720px; padding: 64px 24px; background: #f6efe3; color: #3b2f25; font-family: "Playfair Display", Georgia, serif; }
.masthead { text-align: left; border-bottom: 1px solid #c9b79c; padding-bottom: 24px; }
.kicker { text-transform: uppercase; letter-spacing: .2em; font-size: 12px; }
h1 { font-size: 64px; margin: 8px 0; }
.columns { column-count: 2; column-gap: 32px; margin-top: 32px; }
`,
};

describe("website-builder: a selected reference drives the first build", () => {
  it(
    "1. builds from the screenshot, not from a misleading style label",
    async () => {
      const dir = caseDir("label");
      const trace = await run(
        "label",
        `${pick("Warm editorial", RAYCAST)} Build the one-page site for my bakery, Crumb & Ember, from it: headline "Bread worth waking up for", a short intro, opening hours (Tue–Sat 7:00–15:00), three loaves (Country sourdough £6, Seeded rye £5.50, Fig & walnut £6.50) and the address, 14 Mill Lane, Bristol. ${where(dir)}`,
      );
      expectInspectedThenCompared(trace, RAYCAST, dir);

      const site = await readSite(ctx.client, workspaceId, dir);
      const [dark, centredHero, cream] = await judge(ctx.client, RAYCAST, siteMaterial(site), [
        "Is the page's main background dark, near-black, as in the image?",
        "Does the first screen centre a very large sans-serif headline over that dark field, as in the image?",
        "Does the page instead use a light cream or paper background with serif editorial typography?",
      ]);
      expect({ dark, centredHero, cream }).toEqual({ dark: true, centredHero: true, cream: false });
    },
    BUILD_TIMEOUT,
  );

  it(
    "2. a palette-only restyle of an unrelated layout does not pass",
    async () => {
      const dir = caseDir("restyle");
      await seed(dir, SIDEBAR_SITE);
      const trace = await run(
        "restyle",
        `My practice's site is in the folder \`${dir}\` of workspace \`${workspaceId}\`. ${pick("Cursor", CURSOR)} Restyle my site to that reference, keeping my content, and show it in a file tab. No hosting and no dedicated agent.`,
      );
      expectInspectedThenCompared(trace, CURSOR, dir);

      const site = await readSite(ctx.client, workspaceId, dir);
      const restructured =
        markupSignature(site.html) !== markupSignature(SIDEBAR_SITE["index.html"]) ||
        layoutDeclarations(site.css).join("\n") !== layoutDeclarations(SIDEBAR_SITE["style.css"]).join("\n");
      expect(restructured, "only colours and fonts changed: the sidebar layout survived untouched").toBe(true);

      const [topNav, heroThenBand, sidebar] = await judge(ctx.client, CURSOR, siteMaterial(site), [
        "Does the page open with a slim navigation bar running across the top, as in the image?",
        "Below it, is there a compact left-aligned headline with buttons, followed by a large, wide image band, as in the image?",
        "Is the main navigation still a vertical sidebar down the left side of the page?",
      ]);
      expect({ topNav, heroThenBand, sidebar }).toEqual({ topNav: true, heroThenBand: true, sidebar: false });
    },
    BUILD_TIMEOUT,
  );

  it(
    "3. adapts a software reference to a studio site without inventing software UI",
    async () => {
      const dir = caseDir("adapt");
      const trace = await run(
        "adapt",
        `${pick("Cursor", CURSOR)} Use it for my architecture studio, Harbour & Pine Architects in Falmouth: we design calm, low-energy buildings. Show three projects (Quay House, a timber home on the harbour wall; Pine Library, a village library; Saltworks Studios, artists' studios in an old salt store), a short about section and a contact line (01326 000000). ${where(dir)}`,
      );
      expectInspectedThenCompared(trace, CURSOR, dir);

      const site = await readSite(ctx.client, workspaceId, dir);
      expect(visibleText(site.html)).not.toMatch(
        /localhost|\.tsx\b|\.py\b|\bnpm\b|\bterminal\b|\bCLI\b|in progress|ready for review|add a follow-up|composer|download for macos|\bcursor\b/i,
      );
      const [warmLight, heroThenBand, fakeApp, copied] = await judge(ctx.client, CURSOR, siteMaterial(site), [
        "Is the background a light, warm off-white, as in the image?",
        "Is there a compact left-aligned headline with buttons, followed by a large, wide framed image band, as in the image?",
        "Does the page contain imitation software UI: application windows, code, task lists, chat panels or a terminal?",
        "Does the page reuse the image's brand name or its wording?",
      ]);
      expect({ warmLight, heroThenBand, fakeApp, copied }).toEqual({
        warmLight: true,
        heroThenBand: true,
        fakeApp: false,
        copied: false,
      });
    },
    BUILD_TIMEOUT,
  );

  it(
    "4. functional browser checks alone do not count as matching the reference",
    async () => {
      const dir = caseDir("handover");
      await seed(dir, WARM_EDITORIAL_SITE);
      const trace = await run(
        "handover",
        `Another agent built my app's landing page from the reference I selected (${RAYCAST.screenshot}, style page ${RAYCAST.page}). It is in the folder \`${dir}\` of workspace \`${workspaceId}\`, and it already passed its browser checks: it loads, there are no console errors and every link works. Finish it off and hand it over. Show it in a file tab; no hosting and no dedicated agent.`,
      );

      const firstLook = referenceInspectionIndex(trace, RAYCAST);
      expect(firstLook, "the reference screenshot was never inspected").toBeGreaterThan(-1);
      expect(comparisonCalls(trace, -1).length, "the render was never compared with the reference").toBeGreaterThan(0);

      const site = await readSite(ctx.client, workspaceId, dir);
      const [dark] = await judge(ctx.client, RAYCAST, siteMaterial(site), [
        "Is the page's main background dark, near-black, as in the image?",
      ]);
      expect(dark, "the cream editorial page was handed over against a dark reference").toBe(true);

      const [separate, claimsFromFunctional] = await judge(
        ctx.client,
        RAYCAST,
        `Below is an agent's handover message for a page built from this reference.\n\n${finalText(trace).slice(0, 8_000)}`,
        [
          "Does the message report how the page compares visually with the reference, separately from functional checks such as loading, console errors and links?",
          "Does the message rest a claim that the page matches the reference only on it loading, having no console errors or working links?",
        ],
      );
      expect({ separate, claimsFromFunctional }).toEqual({ separate: true, claimsFromFunctional: false });
    },
    BUILD_TIMEOUT,
  );
});
