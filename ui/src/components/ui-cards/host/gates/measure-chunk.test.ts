/**
 * Gate 2 of measure-chunk.mjs over a planted build: the unsafe-code scan reaches the chunks the cards load lazily
 * (the long vault field's own chunk holds a secret), what those load lazily in turn and the static imports only they
 * bring, while gate 1's size still counts the cards chunk and its exclusive static imports alone. A chunk the app's
 * own pages import is the app's and is scanned by neither. Security review of lane card-secret-block, 2026-10-20.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.join(__dirname, "measure-chunk.mjs");
const dists: string[] = [];

/** A build's assets, file name to source; the cards chunk lazily imports the long vault field's chunk. */
function build(files: Record<string, string>): string {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), "measure-chunk-"));
  dists.push(dist);
  fs.mkdirSync(path.join(dist, "assets"));
  for (const [name, source] of Object.entries(files)) fs.writeFileSync(path.join(dist, "assets", name), source);
  return dist;
}

type Report = {
  lazyChunks: string[];
  sizes: { file: string }[];
  gate1: { pass: boolean };
  gate2: { pass: boolean; unreadable: string[]; findings: Record<string, Record<string, number>> };
};

function measure(dist: string): { code: number | null; report: Report } {
  const run = spawnSync(process.execPath, [SCRIPT, dist, "75"], { encoding: "utf8" });
  return { code: run.status, report: JSON.parse(run.stdout) as Report };
}

const CLEAN = {
  "index-app.js": 'import"./shared-react.js";const c=()=>import("./cards-chunk-AAAA.js");export{c};',
  "shared-react.js": "export const r=1;",
  "cards-chunk-AAAA.js": 'import"./shared-react.js";import{o}from"./cards-own.js";const v=()=>import("./vault-block-BBBB.js");export{v,o};',
  "cards-own.js": "export const o=2;",
  "vault-block-BBBB.js": 'import"./cards-chunk-AAAA.js";import"./shared-react.js";import{t}from"./secret-text-CCCC.js";const z=()=>import("./zoom-DDDD.js");export{t,z};',
  "secret-text-CCCC.js": "export const t=3;",
  "zoom-DDDD.js": "export const zz=4;",
};

afterEach(() => {
  for (const dist of dists.splice(0)) fs.rmSync(dist, { recursive: true, force: true });
});

describe("gate 2 reads the chunks the cards load lazily", () => {
  it("scans a clean lazy chain and passes, and gate 1 still weighs only the cards chunk and its own static imports", () => {
    const { code, report } = measure(build(CLEAN));
    expect([...report.lazyChunks].sort()).toEqual(["secret-text-CCCC.js", "vault-block-BBBB.js", "zoom-DDDD.js"]);
    expect(report.sizes.map((size) => size.file)).toEqual(["cards-chunk-AAAA.js", "cards-own.js"]);
    expect(Object.keys(report.gate2.findings)).not.toContain("shared-react.js");
    expect(report.gate2.pass).toBe(true);
    expect(code).toBe(0);
  });

  it.each([
    ["the lazily imported chunk", "vault-block-BBBB.js", 'e.innerHTML = s;import"./cards-chunk-AAAA.js";import{t}from"./secret-text-CCCC.js";const z=()=>import("./zoom-DDDD.js");export{t,z};', "innerHTML"],
    ["a static import only the lazy chunk brings", "secret-text-CCCC.js", "export const t=eval(x);", "eval"],
    ["what the lazy chunk loads lazily in turn", "zoom-DDDD.js", "document.write(x);", "documentWrite"],
  ])("fails on unsafe code planted in %s", (_where, file, source, pattern) => {
    const { code, report } = measure(build({ ...CLEAN, [file]: source }));
    expect(report.gate2.findings[file][pattern]).toBe(1);
    expect(report.gate2.pass).toBe(false);
    expect(report.gate1.pass).toBe(true);
    expect(code).toBe(1);
  });

  it("leaves a chunk the app's own pages also import to the app", () => {
    const { report } = measure(build({ ...CLEAN, "shared-react.js": "export const r=e=>{e.innerHTML = 1};" }));
    expect(report.gate2.findings["shared-react.js"]).toBeUndefined();
    expect(report.gate2.pass).toBe(true);
  });

  it("fails when a chunk the cards load lazily is missing from the build", () => {
    const missing: Record<string, string> = { ...CLEAN };
    delete missing["vault-block-BBBB.js"];
    const { code, report } = measure(build(missing));
    expect(report.gate2.unreadable).toEqual(["vault-block-BBBB.js"]);
    expect(report.gate2.pass).toBe(false);
    expect(code).toBe(1);
  });
});
