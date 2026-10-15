#!/usr/bin/env node
/**
 * Boot the ui dev server and fetch one real route (#584's second fault).
 *
 * ── WHY THE `ui-build` LANE DOES NOT COVER THIS ──────────────────────────
 * #584 had TWO faults and the build lane catches only the first. An alias
 * declared after a shorter alias that is its own prefix resolved wrongly, and
 * `vite build` failed -- that is the one `ui-build` closes. Correcting the
 * order fixed the build and left the DEV SERVER broken, because an alias key
 * shaped like a bare package specifier is treated as a dependency by the
 * dev-time `optimizeDeps` scanner whatever `resolve.alias` says.
 *
 * So there was a state where `vite build` passed, every test passed, every
 * typecheck passed, and the thing the operator actually runs did not start.
 * A fix proven by the build alone would have been reported fixed and shipped
 * broken. This lane exists for that state and nothing else.
 *
 * ── WHAT IT ASSERTS, AND WHY THE LOG AND NOT ONLY THE STATUS ─────────────
 * The failure is at STARTUP, in the dependency scan, and vite still binds a
 * port afterwards. A 200 is therefore not sufficient: the log line
 * "could not be resolved" / "Failed to resolve import" is the signal. Both are
 * checked, and a missing SIGNAL is treated as a failure of this check rather
 * than a pass -- see the readiness timeout below.
 *
 * ── THINGS THAT COST A RUN WHEN THIS WAS DONE BY HAND ────────────────────
 *   * The dev server serves HTTPS with a self-signed certificate. Fetching
 *     http:// returns nothing at all and reads as "the server is dead" -- the
 *     log said it was fine. `rejectUnauthorized: false` for that certificate.
 *   * AND THE SAME TRAP THE OTHER WAY ROUND (old tracker #691). `ui/vite.config.ts`
 *     serves HTTPS only when `dev-certs/_wildcard.localhost+1{,-key}.pem` are
 *     present, and `dev-certs/` is GITIGNORED. So a machine that once ran
 *     `mkcert` serves HTTPS and a fresh checkout serves HTTP -- and this check,
 *     which hard-coded `https:`, then read a perfectly healthy server as dead:
 *     "ready in 206 ms" followed by "did not serve / within 90s". It failed
 *     that way on both Release batteries and in every lane worktree, and
 *     passed in exactly one place: the one checkout that happens to hold two
 *     untracked pem files from 2024. Measured at the same sha: the server
 *     announced `Local: http://localhost:5219/`, `GET http://.../` answered
 *     200 with 7,665 bytes, and `GET https://.../` failed the TLS handshake.
 *     So the scheme is READ FROM THE SERVER'S OWN ANNOUNCEMENT rather than
 *     assumed, and before it has printed one, both are tried.
 *   * A developer's own dev server is usually already up on this repo (:3248
 *     on the box this was written for). `--strictPort` on a distinct port so a
 *     collision FAILS rather than silently answering from someone else's
 *     server, which would pass while proving nothing.
 *
 * ── THE CHILD IS KILLED BEFORE THE VERDICT IS PRINTED ────────────────────
 * `--strictPort` makes a leaked child poison every later run on the box. This
 * check used to send one SIGTERM to the `npx` wrapper and then `process.exit`,
 * awaiting nothing: on a readiness timeout the vite grandchild survived,
 * holding :5217 for over half an hour, and every ui-dev-boot after it failed
 * with "Port already in use" -- a different fault, pointing at the wrong
 * change. The tell was in this check's own message, `exit=null`: it knew the
 * child had not exited and reported the timeout anyway. So the child is spawned
 * as its own process GROUP, the group is signalled (SIGTERM, then SIGKILL), the
 * exit is AWAITED, and the child's fate is part of the verdict.
 *
 * Usage: node scripts/dev-server-boot-check.mjs   (cwd: ui/)
 * Exit: 0 booted and served, 1 did not.
 *
 * Test seams (used by platform-tests/unit/dev-server-boot-check-child-cleanup.test.ts,
 * which drives a server that never becomes ready): DEV_BOOT_SERVER_CMD is a
 * JSON argv array replacing `npx vite ...`, DEV_BOOT_READY_MS shortens the
 * readiness deadline.
 */

import { spawn } from "node:child_process";
import { readdirSync, rmSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import http from "node:http";
import https from "node:https";

const PORT = Number(process.env.DEV_BOOT_PORT || 5217);
const ROUTES = ["/", "/manage/flows"];
/**
 * EVERY ui source module, requested from the dev server.
 *
 * Three cheaper designs were tried against the real #584 break and every one
 * passed, which is why this is the blunt one:
 *
 *   - routes only: a route serves index.html and never touches the graph;
 *   - the entry module plus the dependency scan: the scan reports the fault,
 *     but only on a cold cache AND only sometimes — it did not fire here even
 *     after clearing node_modules/.vite;
 *   - a DERIVED list of files whose relative imports climb out of ui/: the
 *     fault turns a relative import into an ALIAS, so the derivation stops
 *     seeing the file at the moment it breaks.
 *
 * That last one is the lesson worth keeping: **the property it keyed on was
 * the healthy form of the very thing it was looking for.** Asking the server
 * to transform every module cannot be keyed wrong — vite resolves each file's
 * imports on demand and answers 500 when one will not resolve. It costs a few
 * hundred cheap local requests, once.
 */
function uiModules(uiDir) {
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules") continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry)) out.push("/" + relative(uiDir, full));
    }
  };
  walk(join(uiDir, "src"));
  return out;
}

const READY_MS = Number(process.env.DEV_BOOT_READY_MS || 90_000);
/** How long to keep watching after it starts serving, for the dependency scan
 *  that runs behind the first 200. Bounded because the scan is a startup event
 *  with an end, not an open-ended wait. */
const SCAN_MS = Number(process.env.DEV_BOOT_SCAN_MS || 40_000);
const RESOLVE_FAIL = /could not be resolved|Failed to resolve import/i;

// ── THE SCAN ONLY RUNS ON A COLD CACHE ───────────────────────────────────
// With `node_modules/.vite` warm, vite starts and never re-scans, so an
// unresolved import is invisible until a browser requests that exact module.
// This check passed against the real #584 break until the cache was cleared:
// the diagnosis run that DID report it had done `rm -rf node_modules/.vite`
// first, and that turned out to be the whole difference. CI and a fresh
// developer both get a cold cache, so a cold start is also the honest state to
// test. Removing it is a rebuild of the dep cache, nothing else.
rmSync(join(process.cwd(), "node_modules", ".vite"), { recursive: true, force: true });

let log = "";
const serverArgv = process.env.DEV_BOOT_SERVER_CMD
  ? JSON.parse(process.env.DEV_BOOT_SERVER_CMD)
  : ["npx", "vite", "--port", String(PORT), "--strictPort"];
// Own process group, so one signal reaches the whole tree. `npx` execs a
// wrapper and vite may spawn further children; signalling only the direct child
// leaves whatever is actually bound to the port running.
const GROUP_KILL = process.platform !== "win32";
const child = spawn(serverArgv[0], serverArgv.slice(1), {
  stdio: ["ignore", "pipe", "pipe"],
  detached: GROUP_KILL,
});
for (const stream of [child.stdout, child.stderr]) {
  stream.setEncoding("utf8");
  stream.on("data", (chunk) => { log += chunk; });
}

/** Set once, by the only listener that may claim the child has gone. */
let childExit = null;
child.on("exit", (code, signal) => { childExit = { code, signal }; });

/**
 * Is anything still in the child's process group? `kill(-pgid, 0)` is the only
 * honest answer: the DIRECT child exiting proves nothing, because the process
 * that binds the port is the one `npx` handed off to. Signal 0 delivers nothing
 * and throws ESRCH once the group is empty.
 */
function groupAlive() {
  if (typeof child.pid !== "number") return false;
  if (!GROUP_KILL) return !childExit;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalTree(signal) {
  if (!groupAlive()) return;
  try {
    if (GROUP_KILL) process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch { /* raced us to it */ }
}

function waitForExit(ms) {
  if (childExit) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(Boolean(childExit)), ms);
    child.once("exit", () => { clearTimeout(timer); resolve(true); });
  });
}

async function waitForGroupGone(ms) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!groupAlive()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !groupAlive();
}

function childFateText() {
  const leader = !childExit
    ? `pid ${child.pid} never exited`
    : childExit.signal
      ? `killed by ${childExit.signal}`
      : `exited with code ${childExit.code}`;
  return groupAlive() ? `${leader}, and its process group is STILL ALIVE` : leader;
}

/** Signal the group and WAIT. Every exit path goes through this, the readiness
 *  timeout included; the returned sentence is reported beside the verdict. */
async function stopAndWait() {
  if (groupAlive()) {
    signalTree("SIGTERM");
    await waitForExit(5_000);
    if (groupAlive()) {
      signalTree("SIGKILL");
      await waitForGroupGone(5_000);
    }
  }
  return childFateText();
}

// Last resort only: an exit handler cannot await, so it cannot be the thing
// that frees the port. SIGKILL rather than SIGTERM, because nothing after this
// point can check whether a polite signal was obeyed.
process.on("exit", () => { signalTree("SIGKILL"); });

// ── WHICH SCHEME, ASKED RATHER THAN ASSUMED (#691) ───────────────────────
// vite prints `➜  Local:   http://localhost:5217/` (or https), coloured, once
// it is listening. That line is the only honest source for the scheme: it is
// decided by whether ui/vite.config.ts found the gitignored dev certs, which
// differs between one developer's checkout and every other environment.
const stripAnsi = (text) => text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "");
/** The scheme this run settled on, for the verdict to name. */
let scheme = null;
function announcedScheme() {
  const match = /Local:\s*(https?):\/\//i.exec(stripAnsi(log));
  return match ? match[1] : null;
}

function requestOnce(protocol, path) {
  const agent = protocol === "https" ? https : http;
  return new Promise((resolve) => {
    const req = agent.request(
      { host: "127.0.0.1", port: PORT, path, method: "GET", rejectUnauthorized: false, timeout: 10_000 },
      (res) => { res.resume(); resolve(res.statusCode ?? 0); },
    );
    req.on("error", () => resolve(0));
    req.on("timeout", () => { req.destroy(); resolve(0); });
    req.end();
  });
}

async function get(path) {
  scheme = announcedScheme() ?? scheme;
  if (scheme) return await requestOnce(scheme, path);
  // Nothing announced yet -- the server may still be starting. Try both and
  // keep whichever answers; a wrong guess here is what made a healthy server
  // read as dead for two whole batteries.
  for (const candidate of ["https", "http"]) {
    const status = await requestOnce(candidate, path);
    if (status) {
      scheme = candidate;
      return status;
    }
  }
  return 0;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const deadline = Date.now() + READY_MS;
let ready = false;
while (Date.now() < deadline) {
  if (RESOLVE_FAIL.test(log)) break;      // fail fast; no point waiting for a port
  if (child.exitCode !== null) break;
  if ((await get("/")) === 200) { ready = true; break; }
  await sleep(1000);
}

// ── THE SCAN FINISHES AFTER THE SERVER STARTS SERVING ────────────────────
// Vite prints "Local: …" and answers `/` within a second or two, and only THEN
// does the dependency scan walk the module graph and report an unresolved
// import. Measured against the real #584 break: `/` answered 200 at ~2s and the
// error appeared at ~25s. An earlier version of this check exited on the first
// 200 and passed against that exact break -- a boot check that could not fail.
// So once it is serving, hold for the scan and keep watching the log.
if (ready) {
  const scanUntil = Date.now() + SCAN_MS;
  while (Date.now() < scanUntil) {
    if (RESOLVE_FAIL.test(log)) break;
    await sleep(1000);
  }
}

const failures = [];
if (RESOLVE_FAIL.test(log)) {
  const line = log.split("\n").find((l) => RESOLVE_FAIL.test(l)) ?? "";
  failures.push(`dev server reported an unresolved import: ${line.trim().slice(0, 200)}`);
}
if (ready) {
  for (const route of ROUTES) {
    const status = await get(route);
    if (status !== 200) failures.push(`${route} answered ${status || "nothing"}, expected 200`);
    else console.log(`  ${route} -> 200`);
  }
  // A route only proves index.html was served; every route serves the same
  // shell without touching the module graph. Ask for a real MODULE, which vite
  // transforms on demand and answers 500 for when one of its imports will not
  // resolve. Belt and braces beside the scan above: two independent signals for
  // the same fault, because this check exists to catch the one that hid.
  const modules = uiModules(process.cwd());
  let bad = 0;
  for (const mod of modules) {
    let status = await get(mod);
    // Retry a NO-ANSWER once, never a real status. A thousand sequential
    // requests can time one out under load, and "the server did not answer in
    // 10s" is not the fault this lane is for; a 500 is, and it fails at once.
    if (status === 0) status = await get(mod);
    if (status !== 200) {
      failures.push(`module ${mod} answered ${status || "nothing"}, expected 200`);
      if (++bad >= 5) {
        failures.push(`(stopped after ${bad} failing modules of ${modules.length}; the rest were not requested)`);
        break;
      }
    }
  }
  console.log(`  ${modules.length} ui modules requested, ${bad} failing`);
}

// Before the verdict, not after it: the readiness message quotes what happened
// to the child, which is the fact that was missing when a leaked vite held the
// strict port through every later run.
const childFate = await stopAndWait();
if (!ready) {
  // The scheme is in the message because its absence is what made this failure
  // unreadable for two batteries: a healthy HTTP server probed over HTTPS
  // reports exactly this line (#691).
  const tried = scheme ? `over ${scheme}` : "over neither https nor http";
  failures.push(
    `dev server did not serve / ${tried} within ${READY_MS / 1000}s (child ${childFate})`,
  );
}

if (failures.length) {
  console.error("dev-server boot FAILED:");
  for (const f of failures) console.error(`  - ${f}`);
  console.error("--- last 25 lines of the dev server log ---");
  console.error(log.split("\n").slice(-25).join("\n"));
  process.exit(1);
}
console.log(`dev server booted on ${scheme ?? "?"}://127.0.0.1:${PORT} and served ${ROUTES.length} route(s)`);
process.exit(0);
