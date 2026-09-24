// The publish gate for the model catalogue. The models-publish workflow runs it
// before signing, and it runs locally the same way:
//
//   node scripts/models-catalogue/check.mjs src/catalog/models [previous]
//
// It reads the catalogue's source directory (index.jsonc plus one <provider>.jsonc
// per provider) through the runtime's own validator, src/catalog/catalogue-format.ts,
// so the gate and the runtime refuse exactly the same files. Node strips the
// types itself (Node 22.18 or later), so this runs on a bare checkout.
//
// `previous` is what is currently published: the legacy single models.json
// (revision 1). When it is given, the revision must go up, and every model
// that left the catalogue must be named in its provider's `superseded`,
// `removed` or `disabled` (operator ruling, 2026-09-24).
// Exits non-zero with one line per problem.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  compileRemovedPattern,
  parseJsonc,
  readIndexSource,
  readProviderFile,
} from "../../src/catalog/catalogue-format.ts";

const [sourceDir, previousPath] = process.argv.slice(2);
if (!sourceDir) {
  console.error("usage: check.mjs <catalogue source dir> [previous published models.json]");
  process.exit(2);
}

const problems = [];
const fail = (message) => problems.push(message);

function readJsonc(path) {
  try {
    return parseJsonc(readFileSync(path, "utf8"));
  } catch (err) {
    fail(`${path}: not valid JSONC: ${err.message}`);
    return undefined;
  }
}

const indexRead = readIndexSource(readJsonc(join(sourceDir, "index.jsonc")));
if (!indexRead.ok) {
  for (const error of indexRead.errors) {
    fail(error);
  }
}
const index = indexRead.ok ? indexRead.value : { revision: 0, providers: [] };

/** provider id -> the validated file */
const files = new Map();
for (const provider of index.providers) {
  const raw = readJsonc(join(sourceDir, `${provider}.jsonc`));
  if (raw === undefined) {
    continue;
  }
  const read = readProviderFile(raw, { provider });
  if (!read.ok) {
    for (const error of read.errors) {
      fail(error);
    }
    continue;
  }
  files.set(provider, read.value);
}

const isCurrent = (provider, id) => files.get(provider)?.models.some((row) => row.id === id) === true;

/** True when the catalogue says where `provider/id` went. */
function accountedFor(provider, id) {
  const file = files.get(provider);
  const ref = `${provider}/${id}`;
  const removed = [...files.entries()].flatMap(([owner, f]) =>
    f.removed.map((entry) => compileRemovedPattern(owner, entry)),
  );
  return (
    file?.superseded[id] !== undefined ||
    file?.disabled.some((row) => row.id === id) === true ||
    removed.some((pattern) => pattern.test(ref) || pattern.test(id))
  );
}

if (previousPath) {
  let previous;
  try {
    previous = JSON.parse(readFileSync(previousPath, "utf8"));
  } catch (err) {
    fail(`${previousPath}: not valid JSON: ${err.message}`);
  }
  if (previous) {
    if (!(index.revision > previous.revision)) {
      fail(`revision ${index.revision} must be higher than the published ${previous.revision}`);
    }
    for (const [provider, rows] of Object.entries(previous.models ?? {})) {
      for (const row of rows) {
        if (!isCurrent(provider, row.id) && !accountedFor(provider, row.id)) {
          fail(`${provider}/${row.id} left the catalogue without a superseded, removed or disabled entry`);
        }
      }
    }
  }
}

if (problems.length > 0) {
  for (const problem of problems) {
    console.error(`::error::${problem}`);
  }
  console.error(`${problems.length} problem(s) in ${sourceDir}`);
  process.exit(1);
}
const counts = [...files].map(([provider, file]) => `${provider} ${file.models.length}`).join(", ");
const total = [...files.values()].reduce((n, file) => n + file.models.length, 0);
const sum = (pick) => [...files.values()].reduce((n, file) => n + pick(file), 0);
console.log(
  `${sourceDir}: revision ${index.revision}, ${total} models (${counts}), ` +
    `${sum((f) => Object.keys(f.superseded).length)} superseded, ${sum((f) => f.removed.length)} removed, ` +
    `${sum((f) => f.disabled.length)} disabled`,
);
