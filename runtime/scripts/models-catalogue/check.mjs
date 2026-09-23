// The publish gate for the model catalogue. The models-publish workflow runs it
// before signing, and it runs locally the same way:
//
//   node scripts/models-catalogue/check.mjs src/catalog/models.jsonc [previous.json]
//
// `previous.json` is the file currently published. When it is given, the
// revision must go up, and every model that left the catalogue must be named
// in `superseded`, `removed` or `disabled` (operator ruling, 2026-09-24).
// Exits non-zero with one line per problem.

import { readFileSync } from "node:fs";
import { parseJsonc } from "./jsonc.mjs";

const [sourcePath, previousPath] = process.argv.slice(2);
if (!sourcePath) {
  console.error("usage: check.mjs <catalogue.jsonc> [previous.json]");
  process.exit(2);
}

const problems = [];
const fail = (message) => problems.push(message);
const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const isCount = (v) => Number.isInteger(v) && v > 0;

let doc;
try {
  doc = parseJsonc(readFileSync(sourcePath, "utf8"));
} catch (err) {
  console.error(`${sourcePath}: not valid JSONC: ${err.message}`);
  process.exit(1);
}

const TOP_LEVEL = new Set(["schemaVersion", "revision", "models", "superseded", "removed", "disabled", "news"]);
for (const key of Object.keys(doc)) {
  if (!TOP_LEVEL.has(key)) {
    fail(`unknown top-level field "${key}"`);
  }
}
if (doc.schemaVersion !== 1) {
  fail(`schemaVersion must be 1, not ${JSON.stringify(doc.schemaVersion)}`);
}
if (!isCount(doc.revision)) {
  fail(`revision must be a whole number of at least 1, not ${JSON.stringify(doc.revision)}`);
}
if (!isObject(doc.models) || Object.keys(doc.models).length === 0) {
  fail("models must be an object with at least one provider");
}

// provider -> Set of current ids
const current = new Map();
const COST_FIELDS = ["input", "output", "cacheRead", "cacheWrite"];
for (const [provider, rows] of Object.entries(isObject(doc.models) ? doc.models : {})) {
  if (!Array.isArray(rows) || rows.length === 0) {
    fail(`models.${provider} must be a non-empty array`);
    continue;
  }
  const ids = new Set();
  let recommended = 0;
  let chatRows = 0;
  rows.forEach((row, index) => {
    const at = `models.${provider}[${index}]`;
    if (!isObject(row)) {
      fail(`${at} is not an object`);
      return;
    }
    const label = `${provider}/${row.id ?? `#${index}`}`;
    if (typeof row.id !== "string" || !row.id.trim()) {
      fail(`${at} has no id`);
    } else if (ids.has(row.id)) {
      fail(`${label} appears twice`);
    } else {
      ids.add(row.id);
    }
    if (typeof row.name !== "string" || !row.name.trim()) {
      fail(`${label} has no name`);
    }
    if (row.provider !== provider) {
      fail(`${label} says provider ${JSON.stringify(row.provider)} under models.${provider}`);
    }
    for (const field of ["contextWindow", "maxTokens"]) {
      if (row[field] !== undefined && !isCount(row[field])) {
        fail(`${label}.${field} must be a positive whole number`);
      }
    }
    if (row.cost !== undefined) {
      if (!isObject(row.cost)) {
        fail(`${label}.cost must be an object`);
      } else {
        for (const field of COST_FIELDS) {
          const value = row.cost[field];
          if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
            fail(`${label}.cost.${field} must be a number of at least 0`);
          }
        }
      }
    }
    const chat = row.capabilities?.chat !== "unsupported";
    if (chat) {
      chatRows++;
      if (!isCount(row.contextWindow)) {
        fail(`${label} is a chat model with no contextWindow`);
      }
    }
    if (row.recommended === true) {
      recommended++;
    }
  });
  // A provider that serves chat has exactly one default; a specialist-only
  // provider (image, judgement) may have none.
  if (chatRows > 0 && recommended !== 1) {
    fail(`models.${provider} must have exactly one recommended row, has ${recommended}`);
  }
  if (chatRows === 0 && recommended > 1) {
    fail(`models.${provider} has ${recommended} recommended rows`);
  }
  current.set(provider, ids);
}

const isCurrent = (provider, id) => current.get(provider)?.has(id) === true;

const superseded = isObject(doc.superseded) ? doc.superseded : {};
if (doc.superseded !== undefined && !isObject(doc.superseded)) {
  fail("superseded must be an object of provider/id -> successor id");
}
for (const [key, successor] of Object.entries(superseded)) {
  const slash = key.indexOf("/");
  if (slash <= 0) {
    fail(`superseded key "${key}" must be provider/id`);
    continue;
  }
  const provider = key.slice(0, slash);
  const id = key.slice(slash + 1);
  if (isCurrent(provider, id)) {
    fail(`superseded ${key} is still a current row`);
  }
  if (typeof successor !== "string" || !isCurrent(provider, successor)) {
    fail(`superseded ${key} -> ${JSON.stringify(successor)} is not a current ${provider} row`);
  }
  if (superseded[`${provider}/${successor}`] !== undefined) {
    fail(`superseded ${key} -> ${successor} takes two steps; point it at the final row`);
  }
}

const removed = Array.isArray(doc.removed) ? doc.removed : [];
if (doc.removed !== undefined && !Array.isArray(doc.removed)) {
  fail("removed must be an array of { pattern, flags }");
}
const removedPatterns = [];
removed.forEach((entry, index) => {
  try {
    removedPatterns.push(new RegExp(entry.pattern, entry.flags ?? ""));
  } catch (err) {
    fail(`removed[${index}] does not compile: ${err.message}`);
  }
});

const disabled = new Set(Array.isArray(doc.disabled) ? doc.disabled : []);
if (doc.disabled !== undefined && !Array.isArray(doc.disabled)) {
  fail("disabled must be an array of provider/id");
}

if (doc.news !== undefined && doc.news !== null && (typeof doc.news !== "string" || !doc.news.trim())) {
  fail("news must be null or a non-empty Markdown string");
}

if (previousPath) {
  let previous;
  try {
    previous = JSON.parse(readFileSync(previousPath, "utf8"));
  } catch (err) {
    fail(`${previousPath}: not valid JSON: ${err.message}`);
  }
  if (previous) {
    if (!(doc.revision > previous.revision)) {
      fail(`revision ${doc.revision} must be higher than the published ${previous.revision}`);
    }
    for (const [provider, rows] of Object.entries(previous.models ?? {})) {
      for (const row of rows) {
        const ref = `${provider}/${row.id}`;
        if (isCurrent(provider, row.id)) {
          continue;
        }
        const accounted =
          superseded[ref] !== undefined ||
          disabled.has(ref) ||
          removedPatterns.some((pattern) => pattern.test(ref) || pattern.test(row.id));
        if (!accounted) {
          fail(`${ref} left the catalogue without a superseded, removed or disabled entry`);
        }
      }
    }
  }
}

const counts = [...current].map(([provider, ids]) => `${provider} ${ids.size}`).join(", ");
const total = [...current.values()].reduce((n, ids) => n + ids.size, 0);
if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`::error::${problem}`);
  }
  console.error(`${problems.length} problem(s) in ${sourcePath}`);
  process.exit(1);
}
console.log(
  `${sourcePath}: revision ${doc.revision}, ${total} models (${counts}), ` +
    `${Object.keys(superseded).length} superseded, ${removed.length} removed, ${disabled.size} disabled`,
);
