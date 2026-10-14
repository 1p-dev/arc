#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { XMLParser, XMLValidator } from "fast-xml-parser";
import JSZip from "jszip";
import PptxGenJS from "pptxgenjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const jsonOutput = takeFlag("--json");
const renderDuringValidation = takeFlag("--render");

function takeFlag(flag) {
  const index = args.indexOf(flag);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function usage() {
  return `player-one-docs commands:
  doctor [--json]
  pptx build <script.mjs> <output.pptx>
  pptx inspect|validate <input.pptx> [--render] [--json]
  pptx render <input.pptx> <output-dir>
  pptx montage <input.pptx> <output.png>
  pptx replace-text <input.pptx> <replacements.json> <output.pptx>
  pdf inspect|validate|fields <input.pdf> [--json]
  pdf render <input.pdf> <output-dir>
  pdf montage <input.pdf> <output.png>
  pdf fill <input.pdf> <values.json> <output.pdf>
  pdf merge <output.pdf> <input.pdf...>
  pdf split <input.pdf> <output-dir>
  pdf rotate <input.pdf> <degrees> <output.pdf>
  pdf overlay|watermark <input.pdf> <overlay.pdf> <output.pdf>`;
}

function fail(message) {
  throw new Error(message);
}

function print(result, summary) {
  if (jsonOutput) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else process.stdout.write(`${summary ?? JSON.stringify(result, null, 2)}\n`);
}

function commandPath(command) {
  const finder = process.platform === "win32" ? "where.exe" : "which";
  const found = spawnSync(finder, [command], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim().split(/\r?\n/)[0] : null;
}

function run(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const allowed = options.allowedStatuses ?? [0];
  if (result.error) fail(`${command}: ${result.error.message}`);
  if (!allowed.includes(result.status ?? -1)) {
    const detail = [result.stdout, result.stderr].filter(Boolean).join("\n").trim();
    fail(`${command} exited ${result.status}${detail ? `:\n${detail}` : ""}`);
  }
  return { status: result.status ?? 0, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function requireInput(file, label = "input") {
  const absolute = path.resolve(file ?? "");
  let details;
  try { details = await stat(absolute); } catch { fail(`${label} not found: ${absolute}`); }
  if (!details?.isFile()) fail(`${label} is not a file: ${absolute}`);
  return absolute;
}

async function requireNewOutput(file) {
  const absolute = path.resolve(file ?? "");
  if (existsSync(absolute)) fail(`refusing to overwrite existing output: ${absolute}`);
  await mkdir(path.dirname(absolute), { recursive: true });
  return absolute;
}

async function requireEmptyOutputDir(dir) {
  const absolute = path.resolve(dir ?? "");
  if (existsSync(absolute)) {
    const entries = await readdir(absolute);
    if (entries.length) fail(`output directory is not empty: ${absolute}`);
  } else {
    await mkdir(absolute, { recursive: true });
  }
  return absolute;
}

async function withTemp(prefix, fn) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  try { return await fn(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

function numericFileSort(a, b) {
  const an = Number(a.match(/(\d+)(?=\.[^.]+$)/)?.[1] ?? 0);
  const bn = Number(b.match(/(\d+)(?=\.[^.]+$)/)?.[1] ?? 0);
  return an - bn || a.localeCompare(b);
}

function decodeXml(value) {
  return value
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)))
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&amp;/g, "&");
}

function encodeXmlText(value) {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function firstXmlText(xml, tag) {
  const match = xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "i"));
  return match ? decodeXml(match[1].replace(/<[^>]+>/g, "")).trim() : null;
}

async function loadPptx(file) {
  const absolute = await requireInput(file, "PowerPoint file");
  const zip = await JSZip.loadAsync(await readFile(absolute), { checkCRC32: true });
  return { absolute, zip };
}

function relationshipBase(relPath) {
  if (relPath === "_rels/.rels") return "";
  const marker = "/_rels/";
  const index = relPath.lastIndexOf(marker);
  if (index < 0 || !relPath.endsWith(".rels")) return null;
  const sourceDir = relPath.slice(0, index);
  return sourceDir;
}

function normaliseRelationshipTarget(base, target) {
  const clean = target.split("#", 1)[0].replace(/^\//, "");
  let decoded = clean;
  try { decoded = decodeURIComponent(clean); } catch { /* retain literal target */ }
  return path.posix.normalize(path.posix.join(base, decoded));
}

async function validatePptxPackage(file) {
  const { absolute, zip } = await loadPptx(file);
  const errors = [];
  const warnings = [];
  const required = ["[Content_Types].xml", "_rels/.rels", "ppt/presentation.xml", "ppt/_rels/presentation.xml.rels"];
  for (const name of required) if (!zip.file(name)) errors.push(`missing package part: ${name}`);

  const xmlNames = Object.keys(zip.files).filter((name) => !zip.files[name].dir && (name.endsWith(".xml") || name.endsWith(".rels")));
  for (const name of xmlNames) {
    const xml = await zip.file(name).async("string");
    const result = XMLValidator.validate(xml);
    if (result !== true) errors.push(`${name}: invalid XML at line ${result.err?.line ?? "?"}: ${result.err?.msg ?? "unknown error"}`);
  }

  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "" });
  for (const name of xmlNames.filter((entry) => entry.endsWith(".rels"))) {
    const base = relationshipBase(name);
    if (base === null) continue;
    const parsed = parser.parse(await zip.file(name).async("string"));
    const raw = parsed.Relationships?.Relationship ?? [];
    const relationships = Array.isArray(raw) ? raw : [raw];
    for (const rel of relationships) {
      const target = rel?.Target;
      if (!target || rel?.TargetMode === "External" || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      const resolved = normaliseRelationshipTarget(base, target);
      if (!zip.file(resolved)) errors.push(`${name}: missing relationship target ${resolved}`);
    }
  }

  const slideCount = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).length;
  if (slideCount === 0) errors.push("presentation contains no slides");
  const geometryWarnings = await inspectPptxTextGeometry(zip);
  if (geometryWarnings.length) warnings.push(`${geometryWarnings.length} possible text-boundary or text-overlap issue(s); inspect the rendered slides`);
  if (Object.keys(zip.files).some((name) => name.includes("/embeddings/") && !zip.files[name].dir)) warnings.push("presentation contains embedded objects; inspect them before external delivery");
  return { ok: errors.length === 0, file: absolute, slideCount, checkedXmlParts: xmlNames.length, errors, warnings, geometryWarnings };
}

async function inspectPptxTextGeometry(zip) {
  const presentation = await zip.file("ppt/presentation.xml")?.async("string") ?? "";
  const size = presentation.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
  if (!size) return [];
  const width = Number(size[1]);
  const height = Number(size[2]);
  const warnings = [];
  const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort(numericFileSort);
  for (const [slideIndex, name] of slideFiles.entries()) {
    const xml = await zip.file(name).async("string");
    const shapes = [];
    for (const block of xml.match(/<p:sp\b[\s\S]*?<\/p:sp>/g) ?? []) {
      if (!/<a:t(?:\s[^>]*)?>/.test(block)) continue;
      const transform = block.match(/<a:xfrm\b[^>]*>[\s\S]*?<a:off\b[^>]*\bx="(-?\d+)"[^>]*\by="(-?\d+)"[^>]*\/>[\s\S]*?<a:ext\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"[^>]*\/>/);
      if (!transform) continue;
      const identity = block.match(/<p:cNvPr\b[^>]*\bid="([^"]+)"[^>]*\bname="([^"]*)"/);
      const text = [...block.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1])).join(" ").trim();
      const shape = {
        id: identity?.[1] ?? "?",
        name: decodeXml(identity?.[2] ?? "text shape"),
        text: text.slice(0, 80),
        x: Number(transform[1]), y: Number(transform[2]), w: Number(transform[3]), h: Number(transform[4]),
      };
      shapes.push(shape);
      const tolerance = 1000;
      if (shape.x < -tolerance || shape.y < -tolerance || shape.x + shape.w > width + tolerance || shape.y + shape.h > height + tolerance) {
        warnings.push({ slide: slideIndex + 1, type: "text-out-of-bounds", shape: shape.name, text: shape.text });
      }
    }
    for (let leftIndex = 0; leftIndex < shapes.length; leftIndex += 1) {
      for (let rightIndex = leftIndex + 1; rightIndex < shapes.length; rightIndex += 1) {
        const left = shapes[leftIndex];
        const right = shapes[rightIndex];
        const overlapWidth = Math.max(0, Math.min(left.x + left.w, right.x + right.w) - Math.max(left.x, right.x));
        const overlapHeight = Math.max(0, Math.min(left.y + left.h, right.y + right.h) - Math.max(left.y, right.y));
        const overlapArea = overlapWidth * overlapHeight;
        const smallerArea = Math.min(left.w * left.h, right.w * right.h);
        if (smallerArea > 0 && overlapArea / smallerArea >= 0.12) {
          warnings.push({ slide: slideIndex + 1, type: "possible-text-overlap", shapes: [left.name, right.name], text: [left.text, right.text] });
        }
      }
    }
  }
  return warnings.slice(0, 100);
}

async function inspectPptx(file) {
  const { absolute, zip } = await loadPptx(file);
  const presentation = await zip.file("ppt/presentation.xml")?.async("string");
  if (!presentation) fail("ppt/presentation.xml is missing");
  const size = presentation.match(/<p:sldSz\b[^>]*\bcx="(\d+)"[^>]*\bcy="(\d+)"/);
  const slideFiles = Object.keys(zip.files).filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name)).sort(numericFileSort);
  const slides = [];
  for (const [index, name] of slideFiles.entries()) {
    const xml = await zip.file(name).async("string");
    const text = [...xml.matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((match) => decodeXml(match[1])).filter(Boolean);
    slides.push({ number: index + 1, title: text[0] ?? "", text: text.join(" "), file: name });
  }
  const core = await zip.file("docProps/core.xml")?.async("string") ?? "";
  const externalRelationships = await countExternalRelationships(zip);
  return {
    file: absolute,
    slideCount: slides.length,
    sizeInches: size ? { width: Number(size[1]) / 914400, height: Number(size[2]) / 914400 } : null,
    metadata: { title: firstXmlText(core, "dc:title"), creator: firstXmlText(core, "dc:creator"), subject: firstXmlText(core, "dc:subject") },
    externalRelationships,
    slides,
  };
}

async function countExternalRelationships(zip) {
  let count = 0;
  for (const name of Object.keys(zip.files).filter((entry) => entry.endsWith(".rels"))) {
    const xml = await zip.file(name).async("string");
    count += (xml.match(/TargetMode="External"/g) ?? []).length;
  }
  return count;
}

async function buildPptx(scriptFile, outputFile) {
  const script = await requireInput(scriptFile, "deck script");
  const output = await requireNewOutput(outputFile);
  const moduleUrl = `${pathToFileURL(script).href}?player_one_docs=${Date.now()}`;
  const deckModule = await import(moduleUrl);
  const build = deckModule.default ?? deckModule.build;
  if (typeof build !== "function") fail("deck script must export a default function or named build function");
  const deck = await build({ PptxGenJS });
  if (!deck || typeof deck.writeFile !== "function") fail("deck script did not return a PptxGenJS presentation");
  await deck.writeFile({ fileName: output });
  const validation = await validatePptxPackage(output);
  if (!validation.ok) fail(`generated PowerPoint failed validation:\n${validation.errors.join("\n")}`);
  return { ok: true, output, slideCount: validation.slideCount };
}

async function replacePptxText(inputFile, replacementsFile, outputFile) {
  const { absolute, zip } = await loadPptx(inputFile);
  const replacementsPath = await requireInput(replacementsFile, "replacements JSON");
  const output = await requireNewOutput(outputFile);
  const replacements = JSON.parse(await readFile(replacementsPath, "utf8"));
  if (!replacements || Array.isArray(replacements) || typeof replacements !== "object") fail("replacements JSON must be an object of old text to new text");
  let changes = 0;
  const candidates = Object.keys(zip.files).filter((name) => /^ppt\/(slides|notesSlides|charts|diagrams)\/.*\.xml$/.test(name));
  for (const name of candidates) {
    let xml = await zip.file(name).async("string");
    xml = xml.replace(/<(a|m):t(\s[^>]*)?>([\s\S]*?)<\/\1:t>/g, (whole, prefix, attrs = "", rawText) => {
      let text = decodeXml(rawText);
      const before = text;
      for (const [from, to] of Object.entries(replacements)) text = text.split(String(from)).join(String(to));
      if (text === before) return whole;
      changes += 1;
      return `<${prefix}:t${attrs}>${encodeXmlText(text)}</${prefix}:t>`;
    });
    zip.file(name, xml);
  }
  if (changes === 0) fail(`none of the replacement strings matched text runs in ${absolute}`);
  await writeFile(output, await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } }));
  const validation = await validatePptxPackage(output);
  if (!validation.ok) fail(`patched PowerPoint failed validation:\n${validation.errors.join("\n")}`);
  return { ok: true, input: absolute, output, changedRuns: changes };
}

async function libreOfficePdf(input, tempDir) {
  const soffice = commandPath("soffice") ?? commandPath("libreoffice");
  if (!soffice) fail("LibreOffice is not installed");
  const profile = path.join(tempDir, "lo-profile");
  await mkdir(profile, { recursive: true });
  run(soffice, [
    "--headless", "--nologo", "--nodefault", "--nolockcheck", "--nofirststartwizard",
    `-env:UserInstallation=${pathToFileURL(profile).href}`,
    "--convert-to", "pdf", "--outdir", tempDir, input,
  ]);
  const files = (await readdir(tempDir)).filter((name) => name.toLowerCase().endsWith(".pdf"));
  if (!files.length) fail("LibreOffice did not produce a PDF");
  return path.join(tempDir, files[0]);
}

async function renderPdf(inputFile, outputDir) {
  const input = await requireInput(inputFile, "PDF");
  const output = await requireEmptyOutputDir(outputDir);
  return withTemp("player-one-docs-pdf-render-", async (temp) => {
    const prefix = path.join(temp, "page");
    run("pdftoppm", ["-png", "-r", "144", input, prefix]);
    const generated = (await readdir(temp)).filter((name) => /^page-\d+\.png$/.test(name)).sort(numericFileSort);
    if (!generated.length) fail("PDF renderer produced no pages");
    const pages = [];
    for (const [index, name] of generated.entries()) {
      const destination = path.join(output, `page-${String(index + 1).padStart(3, "0")}.png`);
      await copyFile(path.join(temp, name), destination);
      pages.push(destination);
    }
    return pages;
  });
}

async function renderPptx(inputFile, outputDir) {
  const input = await requireInput(inputFile, "PowerPoint file");
  const output = await requireEmptyOutputDir(outputDir);
  return withTemp("player-one-docs-pptx-render-", async (temp) => {
    const pdf = await libreOfficePdf(input, temp);
    const staging = path.join(temp, "pages");
    const pages = await renderPdf(pdf, staging);
    const slides = [];
    for (const [index, page] of pages.entries()) {
      const destination = path.join(output, `slide-${String(index + 1).padStart(3, "0")}.png`);
      await copyFile(page, destination);
      slides.push(destination);
    }
    return slides;
  });
}

async function createMontage(kind, inputFile, outputFile) {
  const output = await requireNewOutput(outputFile);
  return withTemp(`player-one-docs-${kind}-montage-`, async (temp) => {
    const pagesDir = path.join(temp, "pages");
    const pages = kind === "pptx" ? await renderPptx(inputFile, pagesDir) : await renderPdf(inputFile, pagesDir);
    run("montage", [...pages, "-thumbnail", kind === "pptx" ? "480x270" : "360x480", "-tile", "4x", "-geometry", "+12+12", "-background", "#e7e7e7", output]);
    return { ok: true, output, pageCount: pages.length };
  });
}

function pythonExecutable() {
  const candidates = [
    process.env.PLAYER_ONE_DOCS_PYTHON,
    path.join(here, ".venv", "bin", "python"),
    commandPath("python3"),
    commandPath("python"),
  ].filter(Boolean);
  const selected = candidates.find((candidate) => existsSync(candidate));
  if (!selected) fail("Python runtime for player-one-docs is unavailable");
  return selected;
}

function runPdfHelper(commandArgs) {
  const env = { ...process.env, PYTHONPATH: "", PIP_TARGET: "", PYTHONNOUSERSITE: "1" };
  const result = run(pythonExecutable(), [path.join(here, "pdf_ops.py"), ...commandArgs], { env });
  try { return JSON.parse(result.stdout); } catch { fail(`PDF helper returned invalid JSON:\n${result.stdout}`); }
}

async function packageVersion(packageName) {
  try {
    const packageJson = JSON.parse(await readFile(path.join(here, "node_modules", packageName, "package.json"), "utf8"));
    return packageJson.version ?? "unknown";
  } catch { return null; }
}

async function doctor() {
  const commands = ["soffice", "pdftoppm", "pdfinfo", "qpdf", "ocrmypdf", "tesseract", "img2pdf", "pandoc", "weasyprint", "convert", "montage", "fc-match", "markitdown"];
  const binaries = Object.fromEntries(commands.map((command) => [command, commandPath(command)]));
  const nodePackages = {
    pptxgenjs: await packageVersion("pptxgenjs"),
    jszip: await packageVersion("jszip"),
    "fast-xml-parser": await packageVersion("fast-xml-parser"),
  };
  let python = null;
  try { python = runPdfHelper(["doctor"]); } catch (error) { python = { ok: false, error: error.message }; }
  const missing = Object.entries(binaries).filter(([, value]) => !value).map(([name]) => name);
  const missingNodePackages = Object.entries(nodePackages).filter(([, value]) => !value).map(([name]) => name);
  return { ok: missing.length === 0 && missingNodePackages.length === 0 && python?.ok === true, binaries, nodePackages, python, missing, missingNodePackages };
}

async function main() {
  const [scope, action, ...rest] = args;
  if (!scope || scope === "help" || scope === "--help" || scope === "-h") {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  if (scope === "doctor") {
    const result = await doctor();
    print(result, result.ok ? "player-one-docs toolchain is ready" : `player-one-docs toolchain is incomplete: ${[...result.missing, ...result.missingNodePackages].join(", ")}`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (scope === "pptx") {
    if (action === "build") {
      const result = await buildPptx(rest[0], rest[1]);
      print(result, `built ${result.output} (${result.slideCount} slides)`);
      return;
    }
    if (action === "inspect") {
      const result = await inspectPptx(rest[0]);
      print(result, `${result.slideCount} slides, ${result.sizeInches?.width?.toFixed(2) ?? "?"} x ${result.sizeInches?.height?.toFixed(2) ?? "?"} inches`);
      return;
    }
    if (action === "validate") {
      const result = await validatePptxPackage(rest[0]);
      if (renderDuringValidation && result.ok) {
        result.renderedSlides = await withTemp("player-one-docs-pptx-validation-", (temp) => renderPptx(rest[0], path.join(temp, "slides")).then((pages) => pages.length));
      }
      print(result, result.ok ? `PowerPoint is valid (${result.slideCount} slides)` : result.errors.join("\n"));
      if (!result.ok) process.exitCode = 1;
      return;
    }
    if (action === "render") {
      const pages = await renderPptx(rest[0], rest[1]);
      print({ ok: true, pages }, `rendered ${pages.length} slides to ${path.resolve(rest[1])}`);
      return;
    }
    if (action === "montage") {
      const result = await createMontage("pptx", rest[0], rest[1]);
      print(result, `wrote ${result.output}`);
      return;
    }
    if (action === "replace-text") {
      const result = await replacePptxText(rest[0], rest[1], rest[2]);
      print(result, `wrote ${result.output} (${result.changedRuns} text runs changed)`);
      return;
    }
  }
  if (scope === "pdf") {
    if (["inspect", "validate", "fields"].includes(action)) {
      const input = await requireInput(rest[0], "PDF");
      const result = runPdfHelper([action, input]);
      if (action === "validate" && commandPath("qpdf")) {
        const qpdf = run("qpdf", ["--check", input], { allowedStatuses: [0, 2, 3] });
        result.qpdf = { ok: qpdf.status === 0, warnings: qpdf.status === 3, output: `${qpdf.stdout}${qpdf.stderr}`.trim() };
        result.ok = result.ok && qpdf.status !== 2;
      }
      print(result, action === "validate" ? (result.ok ? "PDF is valid" : (result.errors ?? []).join("\n")) : JSON.stringify(result, null, 2));
      if (action === "validate" && !result.ok) process.exitCode = 1;
      return;
    }
    if (action === "render") {
      const pages = await renderPdf(rest[0], rest[1]);
      print({ ok: true, pages }, `rendered ${pages.length} pages to ${path.resolve(rest[1])}`);
      return;
    }
    if (action === "montage") {
      const result = await createMontage("pdf", rest[0], rest[1]);
      print(result, `wrote ${result.output}`);
      return;
    }
    if (action === "fill") {
      const input = await requireInput(rest[0], "PDF");
      const values = await requireInput(rest[1], "values JSON");
      const output = await requireNewOutput(rest[2]);
      const result = runPdfHelper(["fill", input, values, output]);
      print(result, `wrote ${output}`);
      return;
    }
    if (action === "merge") {
      const output = await requireNewOutput(rest[0]);
      if (rest.length < 3) fail("pdf merge needs an output and at least two input PDFs");
      const inputs = [];
      for (const input of rest.slice(1)) inputs.push(await requireInput(input, "PDF"));
      const result = runPdfHelper(["merge", output, ...inputs]);
      print(result, `wrote ${output}`);
      return;
    }
    if (action === "split") {
      const input = await requireInput(rest[0], "PDF");
      const output = await requireEmptyOutputDir(rest[1]);
      const result = runPdfHelper(["split", input, output]);
      print(result, `wrote ${result.pageCount} pages to ${output}`);
      return;
    }
    if (action === "rotate") {
      const input = await requireInput(rest[0], "PDF");
      const degrees = Number(rest[1]);
      if (!Number.isInteger(degrees) || degrees % 90 !== 0) fail("rotation must be an integer multiple of 90 degrees");
      const output = await requireNewOutput(rest[2]);
      const result = runPdfHelper(["rotate", input, String(degrees), output]);
      print(result, `wrote ${output}`);
      return;
    }
    if (action === "overlay" || action === "watermark") {
      const input = await requireInput(rest[0], "PDF");
      const overlay = await requireInput(rest[1], "overlay PDF");
      const output = await requireNewOutput(rest[2]);
      const result = runPdfHelper([action, input, overlay, output]);
      print(result, `wrote ${output}`);
      return;
    }
  }
  fail(`unknown command\n\n${usage()}`);
}

main().catch((error) => {
  process.stderr.write(`player-one-docs: ${error.message}\n`);
  process.exitCode = 1;
});
