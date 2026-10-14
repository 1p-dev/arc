#!/usr/bin/env node
// Measures the gateway's module load: the `cli-subcli(gateway)` boot step, which is
// `await import("../gateway-cli.js")` in `cli/program/register.subclis.ts` and loads
// and evaluates the gateway's whole eager graph before anything logs.
//
//   node scripts/measure-gateway-import.mjs [--dist dist] [--runs 7] [--pin] [--state <dir>]
//   node scripts/measure-gateway-import.mjs --dist <non-minified dist> --attr out.json
//
// It imports the CLI preamble chunks the way `run-main` does up to that step, then
// times the import of the `gateway-cli` chunk, and exits. It never calls into the
// graph: nothing listens and nothing boots. But evaluating the graph is not free of
// effects: it opens `1p.db` and the orchestration store and writes an A2A identity in
// the state directory, so every run happens in a child with a clean environment, a
// throwaway HOME and state directory (or `--state`, reused so the databases stay
// converged as on a tenant), and no compile cache, which is what a Kubernetes pod
// starts with. `--pin` runs each child on one CPU (taskset), closer to a contended pod.
//
// `--attr` instruments evaluation instead (one run, a build made with
// PLAYER_ONE_NO_MINIFY=1): self time per source module from rolldown's `//#region` markers,
// per lazy `__esmMin` init and bundled CommonJS factory, per external ESM file, plus
// every external CommonJS file loaded (their evaluation is not timed). Instrumented
// timings are inflated; read the ranking. Method and results: engram/inbox/2026-09-28-gateway-module-load.md.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

const CHILD = "MEASURE_GATEWAY_IMPORT_CHILD";

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
}

if (!process.env[CHILD]) {
  const distDir = path.resolve(arg("--dist", "dist"));
  const runs = Number(arg("--runs", "1"));
  const attr = arg("--attr");
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "measure-gateway-import-"));
  const stateDir = path.resolve(arg("--state", path.join(scratch, "state")));
  for (const dir of [stateDir, path.join(scratch, "home"), path.join(scratch, "tmp")]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const env = {
    PATH: process.env.PATH,
    HOME: path.join(scratch, "home"),
    TMPDIR: path.join(scratch, "tmp"),
    PLAYER_ONE_STATE_DIR: stateDir,
    PLAYER_ONE_STATE_DIR: stateDir,
    NODE_ENV: "production",
    [CHILD]: "1",
  };
  const script = fileURLToPath(import.meta.url);
  const command = process.argv.includes("--pin") ? ["taskset", "-c", "0", process.execPath] : [process.execPath];
  const runChild = (extra) =>
    spawnSync(command[0], [...command.slice(1), script, distDir, ...extra], { env, encoding: "utf8" });
  // A fresh state directory makes the first import run the database migrations
  // (about a second); a tenant's are converged, so prime it once, unreported.
  if (!fs.existsSync(path.join(stateDir, "1p.db"))) {
    const primed = runChild([]);
    if (primed.status !== 0) {
      process.stderr.write(primed.stderr);
      process.exit(primed.status ?? 1);
    }
  }
  const results = [];
  for (let i = 0; i < (attr ? 1 : runs); i += 1) {
    const child = runChild(attr ? [path.resolve(attr)] : []);
    if (child.status !== 0) {
      process.stderr.write(child.stderr);
      process.exit(child.status ?? 1);
    }
    const result = JSON.parse(child.stdout.trim().split("\n").pop());
    results.push(result);
    console.log(JSON.stringify(result));
  }
  if (results.length > 1) {
    const ms = results.map((r) => r.gatewayImportMs).toSorted((a, b) => a - b);
    const median = ms[Math.floor(ms.length / 2)];
    console.log(`gateway import: median ${median} ms, min ${ms[0]}, max ${ms.at(-1)} over ${ms.length} runs`);
  }
  if (!process.argv.includes("--state")) {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  process.exit(0);
}

// ---- child: one measured import ----
const distDir = process.argv[2];
const attrOut = process.argv[3];

function moduleName(file) {
  const p = file.replace(/\\/g, "/");
  const nm = p.lastIndexOf("/node_modules/");
  if (nm >= 0) {
    return `node_modules/${p.slice(nm + "/node_modules/".length)}`;
  }
  const rt = p.indexOf("/runtime/");
  return rt >= 0 ? p.slice(rt + "/runtime/".length) : p;
}

if (attrOut) {
  const self = new Map();
  const bytes = new Map();
  const externalCjs = [];
  const stack = [];
  let mismatches = 0;
  let current = "(none)";
  const timer = {
    reset() {
      self.clear();
      externalCjs.length = 0;
    },
    start(name) {
      stack.push({ name, t0: performance.now(), child: 0 });
      current = name;
    },
    end(name) {
      const frame = stack.pop();
      if (!frame || frame.name !== name) {
        mismatches += 1;
        return;
      }
      const dt = performance.now() - frame.t0;
      self.set(frame.name, (self.get(frame.name) ?? 0) + dt - frame.child);
      if (stack.length > 0) {
        stack[stack.length - 1].child += dt;
      }
      current = stack.length > 0 ? stack[stack.length - 1].name : "(none)";
    },
    current: () => current,
  };
  globalThis.__measureGatewayImport = timer;
  const T = "globalThis.__measureGatewayImport";
  const distUrl = `${pathToFileURL(distDir).href}/`;
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      if (!url.startsWith("file:")) {
        return loaded;
      }
      if (loaded.format !== "module" || loaded.source == null) {
        const name = moduleName(fileURLToPath(url));
        if (!bytes.has(name)) {
          bytes.set(name, fs.statSync(fileURLToPath(url)).size);
          externalCjs.push(name);
        }
        return loaded;
      }
      let source = typeof loaded.source === "string" ? loaded.source : Buffer.from(loaded.source).toString("utf8");
      if (url.startsWith(distUrl)) {
        // rolldown's lazy-init helpers: time each body under the region that defined it.
        source = source
          .replace(
            "var __esmMin = (fn, res) => () => (fn && (res = fn(fn = 0)), res);",
            `var __esmMin = (fn, res) => { const n = ${T}.current(); return () => (fn && (${T}.start(n), res = fn(fn = 0), ${T}.end(n)), res); };`,
          )
          .replace(
            "var __commonJSMin = (cb, mod) => () => (mod || cb((mod = { exports: {} }).exports, mod), mod.exports);",
            `var __commonJSMin = (cb, mod) => { const n = ${T}.current(); return () => (mod || (${T}.start(n), cb((mod = { exports: {} }).exports, mod), ${T}.end(n)), mod.exports); };`,
          );
        let region = null;
        let size = 0;
        source = source
          .split("\n")
          .map((line) => {
            if (line.startsWith("//#region ")) {
              region = line.slice("//#region ".length).trim();
              size = 0;
              return `${T}.start(${JSON.stringify(region)});\n${line}`;
            }
            if (line.startsWith("//#endregion") && region) {
              const name = moduleName(region);
              bytes.set(name, (bytes.get(name) ?? 0) + size);
              const end = `${line}\n${T}.end(${JSON.stringify(region)});`;
              region = null;
              return end;
            }
            size += line.length + 1;
            return line;
          })
          .join("\n");
      } else if (!/^\s*await\s/m.test(source)) {
        const name = moduleName(fileURLToPath(url));
        bytes.set(name, source.length);
        source = `${T}.start(${JSON.stringify(name)});\n${source}\n;${T}.end(${JSON.stringify(name)});\n`;
      }
      return { ...loaded, source };
    },
  });
  process.on("exit", () => {
    const rows = [...self.entries()]
      .map(([name, ms]) => ({
        name: moduleName(name),
        selfMs: Number(ms.toFixed(3)),
        bytes: bytes.get(moduleName(name)) ?? 0,
      }))
      .toSorted((a, b) => b.selfMs - a.selfMs);
    const other = externalCjs.map((name) => ({ name, bytes: bytes.get(name) }));
    fs.writeFileSync(attrOut, JSON.stringify({ mismatches, openStack: stack.length, rows, other }, null, 1));
  });
}

const read = (file) => fs.readFileSync(path.join(distDir, file), "utf8");
const dynamicChunk = (chunk, stem) => {
  const match = read(chunk).match(new RegExp(`import\\(["\`]\\./(${stem}-[A-Za-z0-9_-]+\\.js)["\`]\\)`));
  if (!match) {
    throw new Error(`no dynamic import of ${stem} in ${chunk}`);
  }
  return match[1];
};
const runMain = dynamicChunk("entry.js", "run-main");
const preamble = [
  "entry.js",
  runMain,
  ...["program", "unhandled-rejections", "program-context", "command-registry", "register.subclis"].map((stem) =>
    dynamicChunk(runMain, stem),
  ),
];
const gatewayCli = fs.readdirSync(distDir).find((file) => /^gateway-cli-[A-Za-z0-9_-]+\.js$/.test(file));
if (!gatewayCli) {
  throw new Error(`no gateway-cli chunk in ${distDir}`);
}
const load = (file) => import(pathToFileURL(path.join(distDir, file)).href);

const p0 = performance.now();
for (const file of preamble) {
  await load(file);
}
const p1 = performance.now();
globalThis.__measureGatewayImport?.reset();
const g0 = performance.now();
await load(gatewayCli);
const g1 = performance.now();
const memory = process.memoryUsage();
console.log(
  JSON.stringify({
    gatewayCli,
    preambleMs: Number((p1 - p0).toFixed(1)),
    gatewayImportMs: Number((g1 - g0).toFixed(1)),
    rssMb: Math.round(memory.rss / 1048576),
    heapUsedMb: Math.round(memory.heapUsed / 1048576),
  }),
);
process.exit(0);
