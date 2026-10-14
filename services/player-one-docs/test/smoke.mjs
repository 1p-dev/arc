#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(here);
const work = await mkdtemp(path.join(os.tmpdir(), "player-one-docs-smoke-"));
const keep = process.env.PLAYER_ONE_DOCS_KEEP_SMOKE === "1";

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? work,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status}):\n${result.error?.message ?? ""}\n${result.stdout ?? ""}\n${result.stderr ?? ""}`);
  }
  return result.stdout;
}

function docs(args) {
  return run(process.execPath, [path.join(root, "cli.mjs"), ...args], {
    env: { ...process.env, PLAYER_ONE_DOCS_PYTHON: process.env.PLAYER_ONE_DOCS_PYTHON ?? path.join(root, ".venv", "bin", "python") },
  });
}

async function assertFile(filename, minimumBytes = 100) {
  const details = await stat(filename);
  if (!details.isFile() || details.size < minimumBytes) throw new Error(`missing or undersized output: ${filename}`);
}

try {
  docs(["doctor", "--json"]);

  const deck = path.join(work, "sample.pptx");
  docs(["pptx", "build", path.join(here, "sample-deck.mjs"), deck]);
  docs(["pptx", "inspect", deck, "--json"]);
  docs(["pptx", "validate", deck, "--render", "--json"]);
  docs(["pptx", "render", deck, path.join(work, "slides")]);
  docs(["pptx", "montage", deck, path.join(work, "slides-overview.png")]);
  await writeFile(path.join(work, "replacements.json"), JSON.stringify({ "Evidence before decoration": "Proof before polish" }));
  const patchedDeck = path.join(work, "sample-patched.pptx");
  docs(["pptx", "replace-text", deck, path.join(work, "replacements.json"), patchedDeck]);
  docs(["pptx", "validate", patchedDeck, "--json"]);
  run("markitdown", [deck, "-o", path.join(work, "deck.md")]);
  if (!(await readFile(path.join(work, "deck.md"), "utf8")).includes("Evidence before decoration")) throw new Error("MarkItDown did not extract the deck title");

  const fixtureDir = path.join(work, "pdf-fixtures");
  await mkdir(fixtureDir);
  const python = process.env.PLAYER_ONE_DOCS_PYTHON ?? path.join(root, ".venv", "bin", "python");
  run(python, [path.join(here, "make-pdf-fixtures.py"), fixtureDir], { env: { ...process.env, PYTHONPATH: "", PIP_TARGET: "", PYTHONNOUSERSITE: "1" } });
  const sourcePdf = path.join(fixtureDir, "source.pdf");
  const formPdf = path.join(fixtureDir, "form.pdf");
  docs(["pdf", "inspect", sourcePdf, "--json"]);
  docs(["pdf", "validate", sourcePdf, "--json"]);
  docs(["pdf", "render", sourcePdf, path.join(work, "pdf-pages")]);
  docs(["pdf", "montage", sourcePdf, path.join(work, "pdf-overview.png")]);
  docs(["pdf", "fields", formPdf, "--json"]);
  docs(["pdf", "fill", formPdf, path.join(fixtureDir, "values.json"), path.join(work, "filled.pdf")]);
  docs(["pdf", "merge", path.join(work, "merged.pdf"), sourcePdf, formPdf]);
  docs(["pdf", "split", sourcePdf, path.join(work, "split")]);
  docs(["pdf", "rotate", sourcePdf, "90", path.join(work, "rotated.pdf")]);
  docs(["pdf", "overlay", sourcePdf, path.join(fixtureDir, "overlay.pdf"), path.join(work, "overlay.pdf")]);
  run("markitdown", [sourcePdf, "-o", path.join(work, "pdf.md")]);
  if (!(await readFile(path.join(work, "pdf.md"), "utf8")).includes("PDF release gate")) throw new Error("MarkItDown did not extract the PDF heading");

  const scanPng = path.join(work, "scan.png");
  run("convert", ["-size", "1400x500", "xc:white", "-fill", "black", "-gravity", "center", "-pointsize", "92", "-annotate", "+0+0", "PLAYER_ONE OCR 2026", scanPng]);
  const scanPdf = path.join(work, "scan.pdf");
  run("img2pdf", [scanPng, "-o", scanPdf]);
  const searchablePdf = path.join(work, "scan-searchable.pdf");
  run("ocrmypdf", ["--skip-text", "--language", "eng", scanPdf, searchablePdf]);
  const ocrText = run("pdftotext", [searchablePdf, "-"]);
  if (!/PLAYER_ONE\s+OCR\s+2026/i.test(ocrText)) throw new Error(`OCR text was not recovered: ${ocrText}`);

  for (const filename of [deck, patchedDeck, path.join(work, "slides-overview.png"), path.join(work, "pdf-overview.png"), path.join(work, "filled.pdf"), path.join(work, "merged.pdf"), searchablePdf]) {
    await assertFile(filename);
  }

  process.stdout.write(`player-one-docs smoke passed: ${work}\n`);
} finally {
  if (!keep) await rm(work, { recursive: true, force: true });
}
