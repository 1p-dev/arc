// Refreshes the index's independent family grades from Epoch AI's benchmark data.
//
//   node scripts/models-catalogue/import-epoch.mjs <epoch data dir> [src/catalog/models] [--write]
//
// <epoch data dir> is https://epoch.ai/data/benchmark_data.zip, extracted. Epoch AI's data is CC BY 4.0: "Epoch AI,
// 'Capabilities & Benchmarking'. Published online at epoch.ai." (index.jsonc's rankingSources carries the credit).
//
// What it computes, for each family FAMILY_EPOCH_NAMES maps to an Epoch model:
//   - overall: the model's Epoch Capabilities Index (ECI, Epoch's own index over its benchmarks);
//   - reasoning, coding, agent: the model's mean implied capability over that category's benchmarks
//     (CATEGORY_BENCHMARKS), on the ECI's own scale: for each benchmark Epoch publishes a difficulty and a slope
//     (edi_scores.csv), and a normalised result p implies a capability of `difficulty + logit(p) / slope`. Averaged
//     over a model's benchmarks, this reproduces its ECI within about two points, so the four grades share a scale;
//   - each grade is round((capability - 130) / 4), held between 0 and 10: 130 grades 0, 170 grades 10.
// Only benchmarks whose results may be used commercially with credit are read: Epoch's own runs, and the Apache-2.0
// and MIT ones (Terminal-Bench 2.0, Aider Polyglot, GSO-Bench). Everything else Epoch collects keeps its owner's
// licence and is left out, even where Epoch has results (dev-skills/models-runbook, "Global grades"). Epoch's raw
// scores are never written anywhere: only the 0 to 10 grades.
//
// With --maker <figures.tsv> it prints instead the grades a maker's own figures give (makerFamilyGrades), on the same
// scale, for the maker-reported entries written by hand with the maker's page cited beside them.
//
// What it writes, with --write, into index.jsonc: each mapped family's `grades` and `evidence` for the grades Epoch
// has, marked "independent", and the Epoch source's `readAt`. A grade Epoch does not have is left as the file has
// it: a maker-reported grade stays until Epoch has one, and then switches (the script names each switch). A family
// the index lacks is reported, not created: add it by hand (its name and reference row), then run this again.
// Without --write it prints what would change and exits 1 when anything would.

import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseJsonc } from "../../src/catalog/catalogue-format.ts";

/** The grade scale: an ECI-scale capability of GRADE_ZERO grades 0, and each GRADE_STEP above it one more point. */
const GRADE_ZERO = 130;
const GRADE_STEP = 4;
/** A normalised result is held inside this margin of 0 and 1 before its logit, so a perfect score stays finite. */
const RESULT_MARGIN = 0.02;

/**
 * The benchmarks each category reads, by Epoch's benchmark names. Each is usable: Epoch's own run (CC BY 4.0) or a
 * permissive licence on its results.
 */
export const CATEGORY_BENCHMARKS = {
  reasoning: [
    "GPQA diamond", // Epoch's run
    "OTIS Mock AIME 2024-2025", // Epoch's run
    "MATH level 5", // Epoch's run
    "FrontierMath-2025-02-28-Private", // Epoch's run
    "FrontierMath-Tiers-1-3-v2-Private", // Epoch's run
    "FrontierMath-Tier-4-2025-07-01-Private", // Epoch's run
    "FrontierMath-Tier-4-v2-Private", // Epoch's run
    "Chess Puzzles", // Epoch's run
    "Mystery Game Puzzles", // Epoch's run
    "EBR-bench", // Epoch's run (strategic decisions in board games)
  ],
  coding: [
    "SWE-Bench verified", // Epoch's run
    "MirrorCode", // Epoch's run
    "Aider polyglot", // Apache-2.0 (Aider-AI/aider's leaderboard data)
    "GSO-Bench", // MIT (gso-bench/gso-experiments)
    "Terminal Bench", // Apache-2.0 (Terminal-Bench 2.0's leaderboard dataset)
  ],
  agent: [
    "Terminal Bench", // Apache-2.0: agents working in a terminal
  ],
};

/**
 * Each family id (index.jsonc `families`) and the Epoch model it is, by the name Epoch's files use (eci_scores.csv
 * `Model`, processed_data_for_eci.csv `Model`). A family with no Epoch model is not listed: its grades are
 * maker-reported, by hand, until Epoch has it.
 */
export const FAMILY_EPOCH_NAMES = {
  "claude-fable-5.1": "Claude Fable 5.1",
  "claude-fable-5.2": "Claude Fable 5.2",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-haiku-4.5": "Claude Haiku 4.5",
  "claude-sonnet-4.6": "Claude Sonnet 4.6",
  "claude-opus-4.6": "Claude Opus 4.6",
  "claude-opus-5.5": "Claude Opus 5.5",
  "deepseek-v4-flash-0731": "DeepSeek V4 Flash 0731",
  "deepseek-v4-pro-0813": "DeepSeek V4 Pro 0813",
  "deepseek-v4.1-flash": "DeepSeek V4.1 Flash",
  "glm-4.7-flash": "glm-4.7-flash",
  "glm-5": "GLM-5",
  "glm-5.1": "GLM-5.1",
  "glm-5.2": "GLM-5.2",
  "glm-5.3": "GLM-5.3",
  "glm-5.3-flash": "GLM-5.3-Flash",
  "gpt-5.3-codex": "GPT-5.3 Codex",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-oss-120b": "gpt-oss-120b",
  "gemini-3-flash": "Gemini 3 Flash",
  "gemini-3.1-flash-lite": "Gemini 3.1 Flash-Lite",
  "gemini-3.1-pro": "Gemini 3.1 Pro",
  "gemini-3.5-flash-lite": "Gemini 3.5 Flash-Lite",
  "gemini-3.8-flash": "Gemini 3.8 Flash",
  "gemini-4-argon": "Gemini 4 Argon",
  "gemini-4-carbon": "Gemini 4 Carbon",
  "gemma-4-31b": "Gemma 4 31B IT",
  "grok-4.20-reasoning": "Grok 4.20",
  "grok-4.7": "Grok 4.7",
  "grok-build-0.1": "Grok Build 0.1",
  "kimi-k2.5": "Kimi K2.5",
  "kimi-k2.6": "Kimi K2.6",
  "kimi-k2.7-code": "Kimi K2.7 Code",
  "kimi-k3": "Kimi K3",
  "minimax-m2.5": "MiniMax-M2.5",
  "minimax-m2.7": "MiniMax-M2.7",
  "minimax-m3": "MiniMax-M3",
  "mistral-large-3": "Mistral Large 3",
  "mistral-medium-3.5": "Mistral Medium 3.5",
  "mistral-small-4": "Mistral Small 4",
  "nemotron-3-super-120b": "Nemotron 3 Super",
  "nemotron-3-ultra-550b": "Nemotron 3 Ultra",
  "qwen3.5-397b-a17b": "Qwen3.5 397B-A17B",
  "qwen3.5-9b": "Qwen3.5-9B",
  "qwen3.7-flash": "Qwen3.7 Flash",
  "qwen3.7-plus": "Qwen3.7-Plus",
  "qwen3.8-27b": "Qwen 3.8 27B",
  "qwen3.8-flash": "Qwen3.8 Flash",
  // The catalogue's row is the 2 August release; Epoch's "Qwen3.8 Max (0902)" is the later update.
  "qwen3.8-max": "Qwen 3.8 Max",
};

const GRADE_NAMES = ["overall", "reasoning", "coding", "agent"];

/** The rows of a CSV file (RFC 4180: quoted fields may hold commas, quotes and line breaks), keyed by its header. */
export function readCsv(path) {
  const text = readFileSync(path, "utf8");
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i += 1;
      } else if (c === '"') {
        quoted = false;
      } else {
        field += c;
      }
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") {
        i += 1;
      }
      record.push(field);
      field = "";
      if (record.length > 1 || record[0] !== "") {
        records.push(record);
      }
      record = [];
    } else {
      field += c;
    }
  }
  if (field !== "" || record.length > 0) {
    record.push(field);
    records.push(record);
  }
  const [header, ...rows] = records;
  return rows.map((row) => Object.fromEntries(header.map((name, i) => [name, row[i] ?? ""])));
}

/** A capability on the ECI scale as a 0 to 10 grade. */
export function gradeOfCapability(capability) {
  return Math.min(10, Math.max(0, Math.round((capability - GRADE_ZERO) / GRADE_STEP)));
}

/**
 * Each mapped family's grades from Epoch's data in `dir`: `{ grades, results }`, where `results` counts the
 * benchmark results behind each category grade. A category with no usable result is left out. `names` maps each
 * family to its Epoch model (FAMILY_EPOCH_NAMES; a test passes its own).
 */
export function epochFamilyGrades(dir, names = FAMILY_EPOCH_NAMES) {
  const eci = new Map(
    readCsv(join(dir, "epoch_capabilities_index", "eci_scores.csv")).map((row) => [row.Model, Number(row.eci)]),
  );
  const difficulty = new Map(
    readCsv(join(dir, "epoch_capabilities_index", "edi_scores.csv")).map((row) => [
      row.benchmark_name,
      { edi: Number(row.edi), slope: Number(row.estimated_slope_scaled) },
    ]),
  );
  // The best normalised result per model and benchmark, across the model's settings (Epoch's own choice for ECI).
  const best = new Map();
  for (const row of readCsv(join(dir, "epoch_capabilities_index", "processed_data_for_eci.csv"))) {
    const key = `${row.Model}\u0000${row.benchmark}`;
    best.set(key, Math.max(best.get(key) ?? 0, Number(row.performance)));
  }
  const capability = (model, benchmark) => {
    const params = difficulty.get(benchmark);
    const result = best.get(`${model}\u0000${benchmark}`);
    if (!params || result === undefined || !Number.isFinite(result)) {
      return undefined;
    }
    const p = Math.min(Math.max(result, RESULT_MARGIN), 1 - RESULT_MARGIN);
    return params.edi + Math.log(p / (1 - p)) / params.slope;
  };
  const out = new Map();
  for (const [family, model] of Object.entries(names)) {
    const grades = {};
    const results = {};
    if (eci.has(model) && Number.isFinite(eci.get(model))) {
      grades.overall = gradeOfCapability(eci.get(model));
      results.overall = 1;
    }
    for (const [category, benchmarks] of Object.entries(CATEGORY_BENCHMARKS)) {
      const found = benchmarks.map((benchmark) => capability(model, benchmark)).filter((x) => x !== undefined);
      if (found.length > 0) {
        grades[category] = gradeOfCapability(found.reduce((sum, x) => sum + x, 0) / found.length);
        results[category] = found.length;
      }
    }
    if (Object.keys(grades).length > 0) {
      out.set(family, { grades, results });
    }
  }
  return out;
}

/**
 * The maker's own published results a maker-reported grade reads, by the name a maker gives each benchmark: the
 * Epoch benchmark whose difficulty and slope place it on the same scale, and the categories it counts for. A figure is
 * read at the maker's highest stated effort, without tools; `benchmark_metadata.csv` gives each benchmark's random
 * baseline and ceiling, as Epoch normalises its own results.
 */
export const MAKER_BENCHMARKS = {
  "GPQA Diamond": { epoch: "GPQA diamond", categories: ["reasoning"] },
  HLE: { epoch: "HLE", categories: ["reasoning"] },
  "ARC-AGI-2": { epoch: "ARC-AGI-2", categories: ["reasoning"] },
  "FrontierMath Tiers 1-3": { epoch: "FrontierMath-Tiers-1-3-v2-Private", categories: ["reasoning"] },
  "SWE-bench Verified": { epoch: "SWE-Bench verified", categories: ["coding"] },
  "Terminal-Bench 2.0": { epoch: "Terminal Bench", categories: ["coding", "agent"] },
  "Aider Polyglot": { epoch: "Aider polyglot", categories: ["coding"] },
  "OSWorld-Verified": { epoch: "OSWorld", categories: ["agent"] },
  // Epoch's parameters are for its binary accuracy: a maker's strict pass rate, never its partial score.
  "OSWorld 2.0": { epoch: "OSWorld 2.0", categories: ["agent"] },
};

/** An overall grade from a maker's own figures needs at least this many of them; one benchmark says too little. */
const MAKER_OVERALL_MIN_FIGURES = 2;

/**
 * Grades from a maker's own figures (`{ family, benchmark, percent }`, benchmark as MAKER_BENCHMARKS names it), on
 * the same scale as Epoch's: each figure is normalised between the benchmark's random baseline and its ceiling and
 * placed by Epoch's difficulty and slope; each category is the mean over its figures, and overall the mean over them
 * all, given at least MAKER_OVERALL_MIN_FIGURES. For a family's `maker-reported` grades, while Epoch has no results of
 * its own for them. A figure on another version of a benchmark (Terminal-Bench 2.1 against Epoch's 2.0) or in other
 * conditions (with tools, pass@k, a subset, a base checkpoint) is left out before it reaches this.
 */
export function makerFamilyGrades(dir, figures) {
  const difficulty = new Map(
    readCsv(join(dir, "epoch_capabilities_index", "edi_scores.csv")).map((row) => [
      row.benchmark_name,
      { edi: Number(row.edi), slope: Number(row.estimated_slope_scaled) },
    ]),
  );
  const range = new Map(
    readCsv(join(dir, "benchmark_metadata.csv")).map((row) => [
      row.benchmark,
      { baseline: Number(row.random_baseline) || 0, ceiling: Number(row.score_ceiling) || 1 },
    ]),
  );
  const byFamily = new Map();
  for (const { family, benchmark, percent } of figures) {
    const known = MAKER_BENCHMARKS[benchmark];
    const params = known ? difficulty.get(known.epoch) : undefined;
    if (!known || !params || !Number.isFinite(percent)) {
      continue;
    }
    const { baseline, ceiling } = range.get(known.epoch) ?? { baseline: 0, ceiling: 1 };
    const normalised = (percent / 100 - baseline) / (ceiling - baseline);
    const p = Math.min(Math.max(normalised, RESULT_MARGIN), 1 - RESULT_MARGIN);
    const capability = params.edi + Math.log(p / (1 - p)) / params.slope;
    const entry = byFamily.get(family) ?? { all: [], reasoning: [], coding: [], agent: [] };
    entry.all.push(capability);
    for (const category of known.categories) {
      entry[category].push(capability);
    }
    byFamily.set(family, entry);
  }
  const mean = (values) => values.reduce((sum, x) => sum + x, 0) / values.length;
  const out = new Map();
  for (const [family, entry] of byFamily) {
    const grades = entry.all.length >= MAKER_OVERALL_MIN_FIGURES ? { overall: gradeOfCapability(mean(entry.all)) } : {};
    const results = entry.all.length >= MAKER_OVERALL_MIN_FIGURES ? { overall: entry.all.length } : {};
    for (const category of ["reasoning", "coding", "agent"]) {
      if (entry[category].length > 0) {
        grades[category] = gradeOfCapability(mean(entry[category]));
        results[category] = entry[category].length;
      }
    }
    out.set(family, { grades, results });
  }
  return out;
}

/** The evidence of each grade a family entry carries, one value per grade. */
function evidenceByGrade(entry) {
  const names = Object.keys(entry?.grades ?? {});
  return Object.fromEntries(
    names.map((name) => [name, typeof entry.evidence === "string" ? entry.evidence : entry.evidence?.[name]]),
  );
}

/**
 * A family's merged grades: Epoch's where it has them (independent), the entry's own otherwise. Returns the grades
 * and evidence in the file's form (one evidence value when every grade shares it) and the grades that switched from
 * maker-reported to independent.
 */
export function mergeFamily(entry, epoch) {
  const before = evidenceByGrade(entry);
  const grades = {};
  const evidence = {};
  const switched = [];
  for (const name of GRADE_NAMES) {
    if (epoch?.grades[name] !== undefined) {
      grades[name] = epoch.grades[name];
      evidence[name] = "independent";
      if (before[name] === "maker-reported") {
        switched.push(name);
      }
    } else if (entry?.grades?.[name] !== undefined) {
      grades[name] = entry.grades[name];
      evidence[name] = before[name];
    }
  }
  const kinds = new Set(Object.values(evidence));
  return { grades, evidence: kinds.size === 1 ? [...kinds][0] : evidence, switched };
}

// ── Writing index.jsonc in place ────────────────────────────────────────────
// The index is hand-edited JSONC with comments, so it is changed in place: only a family's `grades` and `evidence`
// values, and the Epoch source's `readAt`, are replaced, and every comment stays.

/** The index of the character that closes the value starting at `start` (an object, an array or a string). */
function valueEnd(text, start) {
  const open = text[start];
  if (open === '"') {
    for (let i = start + 1; i < text.length; i += 1) {
      if (text[i] === "\\") {
        i += 1;
      } else if (text[i] === '"') {
        return i;
      }
    }
    throw new Error("an unterminated string");
  }
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const c = text[i];
    if (c === '"') {
      i = valueEnd(text, i);
    } else if (c === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
    } else if (c === "/" && text[i + 1] === "*") {
      i = text.indexOf("*/", i) + 1;
    } else if (c === open) {
      depth += 1;
    } else if (c === close) {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  throw new Error(`an unclosed ${open}`);
}

/** The span of `"key": <value>` directly inside the object whose braces are at [from, to], or undefined. */
function memberSpan(text, from, to, key) {
  let depth = 0;
  for (let i = from + 1; i < to; i += 1) {
    const c = text[i];
    if (c === "/" && text[i + 1] === "/") {
      i = text.indexOf("\n", i);
      continue;
    }
    if (c === "{" || c === "[") {
      i = valueEnd(text, i);
      continue;
    }
    if (c === '"') {
      const end = valueEnd(text, i);
      if (depth === 0 && text.slice(i + 1, end) === key && /^\s*:/.test(text.slice(end + 1))) {
        const colon = text.indexOf(":", end);
        let valueStart = colon + 1;
        while (/\s/.test(text[valueStart])) {
          valueStart += 1;
        }
        return { keyStart: i, valueStart, valueEnd: valueEnd(text, valueStart) };
      }
      i = end;
    }
  }
  return undefined;
}

/** JSON the way the catalogue's files write a small value: one line, a space after each colon and comma. */
function inlineJson(value) {
  return JSON.stringify(value)
    .replaceAll('":', '": ')
    .replaceAll(",", ", ")
    .replaceAll("{", "{ ")
    .replaceAll("}", " }");
}

/** Sets `"key": value` inside the object at [from, to]: replaces the value, or adds the member after `after`'s. */
function setMember(text, from, to, key, value, after) {
  const span = memberSpan(text, from, to, key);
  if (span) {
    return text.slice(0, span.valueStart) + inlineJson(value) + text.slice(span.valueEnd + 1);
  }
  const anchor = memberSpan(text, from, to, after);
  if (!anchor) {
    throw new Error(`no ${after} to add ${key} after`);
  }
  const lineStart = text.lastIndexOf("\n", anchor.keyStart) + 1;
  const indent = text.slice(lineStart, anchor.keyStart);
  const comma = text.indexOf(",", anchor.valueEnd);
  return `${text.slice(0, comma + 1)}\n${indent}"${key}": ${inlineJson(value)},${text.slice(comma + 1)}`;
}

/** index.jsonc's text with each family's grades and evidence set, and the Epoch source read on `readAt`. */
export function writeFamilies(text, families, readAt) {
  let out = text;
  const root = out.indexOf("{", out.search(/^\{/m));
  for (const [id, { grades, evidence }] of families) {
    const block = memberSpan(out, root, valueEnd(out, root), "families");
    const entry = memberSpan(out, block.valueStart, block.valueEnd, id);
    if (!entry) {
      throw new Error(`index.jsonc has no family ${id}`);
    }
    out = setMember(out, entry.valueStart, entry.valueEnd, "grades", grades, "name");
    const again = memberSpan(out, block.valueStart, valueEnd(out, block.valueStart), id);
    out = setMember(out, again.valueStart, again.valueEnd, "evidence", evidence, "grades");
  }
  const sources = memberSpan(out, root, valueEnd(out, root), "rankingSources");
  if (sources && readAt) {
    let at = sources.valueStart;
    while ((at = out.indexOf("{", at + 1)) !== -1 && at < valueEnd(out, sources.valueStart)) {
      const end = valueEnd(out, at);
      const name = memberSpan(out, at, end, "name");
      if (name && out.slice(name.valueStart, name.valueEnd + 1) === '"Epoch AI"') {
        out = setMember(out, at, end, "readAt", readAt, "credit");
        break;
      }
      at = end;
    }
  }
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const write = args.includes("--write");
  const makerAt = args.indexOf("--maker");
  const makerFile = makerAt >= 0 ? args[makerAt + 1] : undefined;
  const [dataDir, sourceDir = "src/catalog/models"] = args.filter(
    (arg, i) => !arg.startsWith("--") && !(makerAt >= 0 && i === makerAt + 1),
  );
  if (!dataDir) {
    console.error("usage: import-epoch.mjs <epoch data dir> [src/catalog/models] [--write | --maker <figures.tsv>]");
    process.exit(2);
  }
  if (makerFile) {
    // A maker's figures (a TSV of family, benchmark, figure_percent), kept outside the repository: prints the grades
    // they give, for the maker-reported entries written by hand with the maker's page cited beside them.
    const rows = readFileSync(makerFile, "utf8")
      .split("\n")
      .slice(1)
      .map((line) => line.split("\t"))
      .filter((cells) => cells.length >= 3 && cells[2] !== "")
      .map(([family, benchmark, percent]) => ({ family, benchmark, percent: Number(percent) }));
    for (const [family, { grades, results }] of makerFamilyGrades(dataDir, rows)) {
      console.log(`${family}\t${JSON.stringify(grades)}\t${JSON.stringify(results)}`);
    }
    return;
  }
  const indexPath = join(sourceDir, "index.jsonc");
  const text = readFileSync(indexPath, "utf8");
  const index = parseJsonc(text);
  const epoch = epochFamilyGrades(dataDir);
  const families = index.families ?? {};
  const changes = [];
  const merged = new Map();
  for (const [id, grades] of epoch) {
    if (!(id in families)) {
      console.log(`${id}: Epoch has it, and the index has no such family (add it by hand, then run again)`);
      continue;
    }
    const next = mergeFamily(families[id], grades);
    merged.set(id, next);
    const before = JSON.stringify({ grades: families[id].grades, evidence: families[id].evidence });
    const after = JSON.stringify({ grades: next.grades, evidence: next.evidence });
    if (before !== after) {
      changes.push(`${id}: ${before} -> ${after}`);
    }
    for (const name of next.switched) {
      console.log(`${id}: ${name} switches from maker-reported to Epoch's results`);
    }
  }
  const readAt = new Date().toISOString().slice(0, 10);
  for (const change of changes) {
    console.log(change);
  }
  if (!write) {
    console.log(
      `${changes.length} famil${changes.length === 1 ? "y" : "ies"} would change; pass --write to write them`,
    );
    process.exit(changes.length > 0 ? 1 : 0);
  }
  writeFileSync(indexPath, writeFamilies(text, merged, readAt));
  console.log(
    `${indexPath}: ${changes.length} famil${changes.length === 1 ? "y" : "ies"} changed, Epoch read on ${readAt}. ` +
      "Raise the revision and run lock.mjs --write.",
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
