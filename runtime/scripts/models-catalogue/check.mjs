// The publish gate for the model catalogue. The models-publish workflow runs it
// before signing, and it runs locally the same way:
//
//   node scripts/models-catalogue/check.mjs [--as-of YYYY-MM-DD] src/catalog/models [previous]
//
// It reads the catalogue's source directory (index.jsonc plus one <provider>.jsonc
// per provider) through the runtime's own validator, src/catalog/catalogue-format.ts,
// so the gate and the runtime refuse exactly the same files. Node strips the
// types itself (Node 22.18 or later), so this runs on a bare checkout.
//
// `previous` is what is currently published: a directory holding the published
// index.json and the provider files it names (the per-provider layout), or the
// legacy single models.json (revision 1). When it is given, the revision must
// go up, and every model that left the catalogue must be named in its
// provider's `superseded`, `removed` or `disabled` (operator ruling, 2026-09-24).
// A row's `otherIds` are ids too, so one that leaves must be named the same way,
// and a dropped id that is now a current row's other id still resolves, so it
// needs nothing more. A row of a kind block (speech, transcription, realtime,
// embedding) must be named the same way in its own block. The rules across provider files (an alias is unique in the
// whole catalogue and never a model id) run here as they run in the runtime, and so do the rules between the index's
// families and the rows that name them (checkFamilyRules), which only the gate, the lock and the build hold.
// The revision lock (revision-lock.jsonc, beside index.jsonc) must agree with
// the content: changed content needs a raised revision and a rewritten lock
// (scripts/models-catalogue/lock.mjs --write), which also regenerates the
// bundled module (bundled-catalogue.generated.ts, the catalogue the runtime
// ships); that module must be what the files generate. Exits non-zero with one
// line per problem.
//
// The request contract (src/catalog/request-contract.ts), the rules every request
// to a row is held to on every path, is swept over every row, current and
// paused: each row's worst-case request on its wire (every effort value a path
// writes, every refusable parameter, an output cap past any model's, a forced
// tool choice), held to the row, must carry nothing the row says its model
// refuses, and the row's output cap must fit its window. So a revision cannot
// publish a row the runtime would send something its model refuses: a row on a
// wire the contract does not know fails here until the runtime learns it.
//
// `--as-of` turns on the retirement rule: a current row whose `retiresOn` is on
// or before that date is refused, and one retiring within 30 days is named as a
// notice. The models-publish workflow passes today's UTC date. Without it there
// is no date check, because the unit tests and the build run this gate too, and
// they must not turn red on a calendar day with no change.

import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  catalogueContentSha256,
  checkAccountReadableByLenientRuntimes,
  checkBundledCatalogueModule,
  checkCatalogueRules,
  checkFamilyRules,
  checkSourceProviderFile,
  checkNewsHistoryKept,
  checkRetirements,
  checkRevisionLock,
  compileRemovedPattern,
  MODEL_KINDS,
  parseJsonc,
  readIndexSource,
  readProviderFile,
  readPublishedIndex,
  readRevisionLock,
  resolveCatalogueInheritance,
  REVISION_LOCK_FILE,
  sha256Hex,
} from "../../src/catalog/catalogue-format.ts";
// Before the request contract loads: it imports the catalogue format by `.js`, as the runtime does.
import "./ts-specifiers.mjs";

const { sweepRowRequestContract } = await import("../../src/catalog/request-contract-check.ts");

const USAGE =
  "usage: check.mjs [--as-of YYYY-MM-DD] [--replace-news] <catalogue source dir> [previous: a published models/ dir, or models.json]";
const args = process.argv.slice(2);
const positional = [];
let asOf;
// --replace-news lets this publish drop or rewrite published news items, when the operator
// asks for the news to be rewritten. Off unless passed, and passed by hand for each publish
// (the models-publish workflow's replace_news input), so the next publish keeps the rule again.
let replaceNews = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--replace-news") {
    replaceNews = true;
  } else if (args[i] === "--as-of") {
    asOf = args[i + 1] ?? "";
    i += 1;
  } else if (args[i].startsWith("--as-of=")) {
    asOf = args[i].slice("--as-of=".length);
  } else {
    positional.push(args[i]);
  }
}
const [sourceDir, previousPath] = positional;
if (!sourceDir || (asOf !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(asOf))) {
  console.error(USAGE);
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
  const authored = checkSourceProviderFile(provider, raw, { requireGrades: true });
  if (!read.ok || authored.length > 0) {
    for (const error of [...(read.ok ? [] : read.errors), ...authored]) {
      fail(error);
    }
    continue;
  }
  files.set(provider, read.value);
  for (const problem of checkAccountReadableByLenientRuntimes(read.value)) {
    fail(problem);
  }
}

if (indexRead.ok && files.size === index.providers.length) {
  const inherited = resolveCatalogueInheritance([...files.values()]);
  if (!inherited.ok) {
    for (const problem of inherited.errors) {
      fail(problem);
    }
  } else {
    for (const resolvedFile of inherited.value) {
      files.set(resolvedFile.provider, resolvedFile);
    }
  }
  for (const problem of checkCatalogueRules([...files.values()])) {
    fail(problem);
  }
  // The index's families and the rows that name them (a row's family exists, a
  // reference is one of its family's rows, a maker price is written once).
  const familyInput = {
    ...(index.families !== undefined ? { families: index.families } : {}),
    providers: index.providers.map((id) => {
      const file = files.get(id);
      return { id, billing: file.billing, models: file.models, disabled: file.disabled };
    }),
  };
  for (const problem of checkFamilyRules(familyInput)) {
    fail(problem);
  }
}

// The request contract, over every row a request can be sent to (see the header).
for (const [provider, file] of files) {
  for (const row of [...file.models, ...file.disabled]) {
    for (const problem of sweepRowRequestContract(provider, row)) {
      fail(problem);
    }
  }
}

// The retirement rule, only on the date the caller names (see the header).
if (asOf !== undefined) {
  try {
    const { problems: retired, notices } = checkRetirements(files.values(), asOf);
    for (const problem of retired) {
      fail(problem);
    }
    for (const notice of notices) {
      console.log(`::notice::${notice}`);
    }
  } catch (err) {
    fail(err.message);
  }
}

// The revision lock, over the raw files as they will be published.
if (indexRead.ok && files.size === index.providers.length) {
  const lockPath = join(sourceDir, REVISION_LOCK_FILE);
  if (!existsSync(lockPath)) {
    fail(`${REVISION_LOCK_FILE} is missing: run \`node scripts/models-catalogue/lock.mjs ${sourceDir} --write\``);
  } else {
    const lock = readRevisionLock(readJsonc(lockPath));
    if (!lock.ok) {
      for (const error of lock.errors) {
        fail(error);
      }
    } else {
      const raw = new Map(
        index.providers.map((provider) => [provider, readJsonc(join(sourceDir, `${provider}.jsonc`))]),
      );
      for (const problem of checkRevisionLock(lock.value, index.revision, catalogueContentSha256(index, raw))) {
        fail(problem);
      }
    }
  }
  // The bundled module is what the runtime ships, so it must be what these
  // files generate: a JSONC edit without `lock.mjs --write` is refused here.
  for (const problem of checkBundledCatalogueModule(sourceDir)) {
    fail(problem);
  }
}

const same = (a, b) => a.toLowerCase() === b.toLowerCase();
const namesRow = (row, id) => same(row.id, id) || (row.otherIds ?? []).some((other) => same(other, id));

/** True when `provider/id` is still a current row, by its id or one of its other ids. */
const isCurrent = (provider, id) => files.get(provider)?.models.some((row) => namesRow(row, id)) === true;

/** True when the catalogue says where `provider/id` went. */
function accountedFor(provider, id) {
  const file = files.get(provider);
  const ref = `${provider}/${id}`;
  const removed = [...files.entries()].flatMap(([owner, f]) =>
    f.removed.map((entry) => compileRemovedPattern(owner, entry)),
  );
  return (
    Object.keys(file?.superseded ?? {}).some((key) => same(key, id)) ||
    file?.disabled.some((row) => namesRow(row, id)) === true ||
    removed.some((pattern) => pattern.test(ref) || pattern.test(id))
  );
}

/** True when `provider/id` is still a current row of its kind block. */
const isCurrentOfKind = (provider, kind, id) =>
  files.get(provider)?.[kind]?.models.some((row) => namesRow(row, id)) === true;

/** True when the provider's kind block says where `provider/id` went. */
function accountedForOfKind(provider, kind, id) {
  const block = files.get(provider)?.[kind];
  if (block === undefined) {
    return false;
  }
  const ref = `${provider}/${id}`;
  return (
    Object.keys(block.superseded).some((key) => same(key, id)) ||
    block.disabled.some((row) => namesRow(row, id)) ||
    block.removed.some((entry) => compileRemovedPattern(provider, entry).test(ref))
  );
}

/**
 * What is published now, as { revision, news, newsHistory, models: { provider: rows },
 * kinds: { provider: { kind: rows } } }, from either layout (the legacy one has no kinds).
 */
function readPrevious(path) {
  if (!statSync(path).isDirectory()) {
    return JSON.parse(readFileSync(path, "utf8"));
  }
  const indexBytes = readFileSync(join(path, "index.json"), "utf8");
  const published = readPublishedIndex(JSON.parse(indexBytes));
  if (!published.ok) {
    throw new Error(published.errors.join("; "));
  }
  const models = {};
  const kinds = {};
  for (const entry of published.value.providers) {
    const bytes = readFileSync(join(path, entry.url), "utf8");
    if (sha256Hex(bytes) !== entry.sha256) {
      throw new Error(`${entry.url} does not match the published index's sha256`);
    }
    const doc = JSON.parse(bytes);
    models[entry.id] = doc.models ?? [];
    kinds[entry.id] = Object.fromEntries(
      MODEL_KINDS.filter((kind) => Array.isArray(doc[kind]?.models)).map((kind) => [kind, doc[kind].models]),
    );
  }
  return {
    revision: published.value.revision,
    news: published.value.news,
    newsHistory: published.value.newsHistory,
    models,
    kinds,
  };
}

if (previousPath) {
  let previous;
  try {
    previous = readPrevious(previousPath);
  } catch (err) {
    fail(`${previousPath}: the published catalogue cannot be read: ${err.message}`);
  }
  if (previous) {
    if (!(index.revision > previous.revision)) {
      fail(`revision ${index.revision} must be higher than the published ${previous.revision}`);
    } else if (typeof previous.news === "string" && index.news === previous.news) {
      // News carries over a revision bump unless someone clears it, and the UI
      // shows each revision's news once: the same item would show twice.
      fail("the news is the published revision's news; set it to null or write a new item");
    }
    const newsProblems = checkNewsHistoryKept(previous, index);
    if (replaceNews) {
      if (newsProblems.length > 0) {
        console.log(`--replace-news: ${newsProblems.length} published news item(s) dropped or rewritten, as asked`);
      }
    } else {
      for (const problem of newsProblems) {
        fail(problem);
      }
    }
    for (const [provider, rows] of Object.entries(previous.models ?? {})) {
      for (const row of rows) {
        if (!isCurrent(provider, row.id) && !accountedFor(provider, row.id)) {
          fail(`${provider}/${row.id} left the catalogue without a superseded, removed or disabled entry`);
        }
        for (const otherId of row.otherIds ?? []) {
          if (!isCurrent(provider, otherId) && !accountedFor(provider, otherId)) {
            fail(
              `${provider}/${otherId} (an other id of ${row.id}) left the catalogue without a superseded, removed or disabled entry`,
            );
          }
        }
      }
    }
    for (const [provider, blocks] of Object.entries(previous.kinds ?? {})) {
      for (const [kind, rows] of Object.entries(blocks)) {
        for (const row of rows) {
          for (const id of [row.id, ...(row.otherIds ?? [])]) {
            if (!isCurrentOfKind(provider, kind, id) && !accountedForOfKind(provider, kind, id)) {
              fail(
                `${provider}/${id} (${kind}) left the catalogue without a superseded, removed or disabled entry in its ${kind} block`,
              );
            }
          }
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
const kindCounts = MODEL_KINDS.map((kind) => `${sum((f) => f[kind]?.models.length ?? 0)} ${kind}`).join(", ");
console.log(
  `${sourceDir}: revision ${index.revision}, ${total} models (${counts}), ` +
    `${sum((f) => Object.keys(f.superseded).length)} superseded, ${sum((f) => f.removed.length)} removed, ` +
    `${sum((f) => f.disabled.length)} disabled; other kinds: ${kindCounts}`,
);
