import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { copyCatalogueSources } from "../../test/helpers/catalogue-source.js";
import { NEWS_HISTORY_KEEP, parseJsonc } from "./catalogue-format.js";
import { catalogueSourceDir } from "./catalogue-holder.js";

// The publish gate runs as the workflow runs it: plain `node` on the .mjs,
// which imports catalogue-format.ts through Node's own type stripping.
const RUNTIME_ROOT = path.resolve(catalogueSourceDir(), "..", "..", "..");
const CHECK = path.join(RUNTIME_ROOT, "scripts", "models-catalogue", "check.mjs");
const SIGN = path.join(RUNTIME_ROOT, "scripts", "models-catalogue", "sign.mjs");
const LOCK = path.join(RUNTIME_ROOT, "scripts", "models-catalogue", "lock.mjs");

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * The first provider in `dir`'s index that serves chat rows. The tests that change a chat row take it, rather than
 * the index's first provider, which may carry only a kind block (Player One Voice, transcription only, leads the index).
 */
function firstChatProvider(dir: string): string {
  const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
  const found = index.providers.find(
    (provider) => ((readJsonc(path.join(dir, `${provider}.jsonc`)) as { models?: unknown[] }).models ?? []).length > 0,
  );
  if (found === undefined) {
    throw new Error("no provider in the index serves chat rows");
  }
  return found;
}

function runCheck(...args: string[]): { status: number; output: string } {
  try {
    const stdout = execFileSync(process.execPath, [CHECK, ...args], { encoding: "utf8", stdio: "pipe" });
    return { status: 0, output: stdout };
  } catch (err) {
    const failure = err as { status?: number; stdout?: string; stderr?: string };
    return { status: failure.status ?? -1, output: `${failure.stdout ?? ""}${failure.stderr ?? ""}` };
  }
}

/** A writable copy of the catalogue source directory, with the public key and the generated module beside it. */
function copySources(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "models-gate-"));
  temps.push(root);
  return copyCatalogueSources(root);
}

function readJsonc(file: string): Record<string, unknown> {
  return parseJsonc(fs.readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** Raises the revision and rewrites the lock, as the recipe says to after an edit. */
function raiseRevision(dir: string): void {
  const file = path.join(dir, "index.jsonc");
  const index = readJsonc(file) as { revision: number };
  fs.writeFileSync(file, JSON.stringify({ ...index, revision: index.revision + 1 }));
  execFileSync(process.execPath, [LOCK, dir, "--write"], { stdio: "pipe" });
}

/**
 * Clears the index's news into its history and raises the revision, as the
 * recipe says a revision that clears news does. `revision` is the revision the
 * news was published at (the index's own, unless it has moved on since).
 * Trims the oldest item off the end once the history passes NEWS_HISTORY_KEEP,
 * matching readIndexSource and checkNewsHistoryKept.
 */
function clearNewsIntoHistory(dir: string, revision?: number): void {
  const file = path.join(dir, "index.jsonc");
  const index = readJsonc(file) as {
    revision: number;
    news: string | null;
    newsHistory?: Array<{ revision: number; text: string }>;
  };
  const kept = index.newsHistory ?? [];
  const history =
    index.news === null
      ? kept
      : [
          { revision: revision ?? index.revision, text: index.news },
          ...kept.filter((item) => item.revision !== (revision ?? index.revision)),
        ].slice(0, NEWS_HISTORY_KEEP);
  fs.writeFileSync(
    file,
    JSON.stringify({ ...index, news: null, ...(history.length > 0 ? { newsHistory: history } : {}) }),
  );
  raiseRevision(dir);
}

/** The single-file shape revision 1 was published in, built from a source directory. */
function legacyPublished(dir: string, revision: number): string {
  const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
  const models = Object.fromEntries(
    index.providers.map((provider) => [
      provider,
      (readJsonc(path.join(dir, `${provider}.jsonc`)).models as unknown[]) ?? [],
    ]),
  );
  const file = path.join(dir, "previous.json");
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, revision, models }));
  return file;
}

describe("the models-publish gate (check.mjs)", () => {
  it("passes the catalogue in the repository", () => {
    const result = runCheck(catalogueSourceDir());
    expect(result.output).toContain("models (");
    expect(result.status).toBe(0);
  });

  it("refuses a revision that does not go up", () => {
    const dir = copySources();
    const revision = (readJsonc(path.join(dir, "index.jsonc")) as { revision: number }).revision;
    const result = runCheck(dir, legacyPublished(dir, revision));
    expect(result.status).toBe(1);
    expect(result.output).toContain(`must be higher than the published ${revision}`);
  });

  it("refuses a row that leaves without a superseded, removed or disabled entry", () => {
    const dir = copySources();
    const previous = legacyPublished(dir, 0);
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    const inheritedTargets = new Set<string>();
    for (const provider of index.providers) {
      const doc = readJsonc(path.join(dir, `${provider}.jsonc`)) as {
        models?: Array<{ inheritsFrom?: string }>;
        disabled?: Array<{ inheritsFrom?: string }>;
      };
      for (const row of [...(doc.models ?? []), ...(doc.disabled ?? [])]) {
        if (typeof row.inheritsFrom === "string") {
          inheritedTargets.add(row.inheritsFrom);
        }
      }
    }
    // Drop the first row that nothing else depends on, as an author deleting a row would.
    for (const provider of index.providers) {
      const file = path.join(dir, `${provider}.jsonc`);
      const doc = readJsonc(file) as {
        models: Array<{ id: string; recommended?: boolean; defaultFrom?: unknown }>;
        superseded: Record<string, string>;
      };
      const successors = new Set(Object.values(doc.superseded));
      // A row that claims a default is a default's too: it can't be switched off as it stands.
      const dropped = doc.models.find(
        (row) =>
          row.recommended !== true &&
          row.defaultFrom === undefined &&
          !successors.has(row.id) &&
          !inheritedTargets.has(`${provider}/${row.id}`),
      );
      if (!dropped) {
        continue;
      }
      fs.writeFileSync(file, JSON.stringify({ ...doc, models: doc.models.filter((row) => row !== dropped) }));
      const result = runCheck(dir, previous);
      expect(result.status).toBe(1);
      expect(result.output).toContain(`${provider}/${dropped.id} left the catalogue without`);

      // Saying where it went is enough (with the revision raised for the edit).
      fs.writeFileSync(
        file,
        JSON.stringify({
          ...doc,
          models: doc.models.filter((row) => row !== dropped),
          disabled: [...((doc as { disabled?: unknown[] }).disabled ?? []), dropped],
        }),
      );
      raiseRevision(dir);
      expect(runCheck(dir, previous).status).toBe(0);
      return;
    }
    throw new Error("no droppable row");
  });

  it("sweeps the request contract over every row: a row whose output cap is above its window is refused", () => {
    const dir = copySources();
    const provider = firstChatProvider(dir);
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as { models: Array<{ id: string; contextWindow?: number; maxTokens?: number }> };
    const row = doc.models.find((candidate) => candidate.contextWindow !== undefined);
    if (!row?.contextWindow) {
      throw new Error(`no ${provider} row carries a context window`);
    }
    const doubled = row.contextWindow * 2;
    doc.models = doc.models.map((candidate) => (candidate === row ? { ...candidate, maxTokens: doubled } : candidate)); // secret-scan-ok: output-token limit
    fs.writeFileSync(file, JSON.stringify(doc));
    raiseRevision(dir);

    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      `${provider}/${row.id}: maxTokens ${row.contextWindow * 2} is above its contextWindow`,
    );
  });

  it("refuses changed content under an unchanged revision (the revision lock)", () => {
    const dir = copySources();
    const file = path.join(dir, `${firstChatProvider(dir)}.jsonc`);
    const doc = readJsonc(file) as { models: Array<Record<string, unknown>> };
    doc.models[0] = { ...doc.models[0], tagline: "Edited without raising the revision" };
    fs.writeFileSync(file, JSON.stringify(doc));

    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain("the catalogue changed but its revision is still");

    raiseRevision(dir);
    expect(runCheck(dir).status).toBe(0);
  });

  it("refuses a cost grade written by hand, in the gate and in the lock, because publishing computes it", () => {
    const dir = copySources();
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    const provider = firstChatProvider(dir);
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as GateDoc;
    Object.assign(doc.models[0], { grades: { power: 5, speed: 5, cost: 5 } });
    fs.writeFileSync(file, JSON.stringify(doc));
    fs.writeFileSync(path.join(dir, "index.jsonc"), JSON.stringify({ ...index, revision: 100_000 }));
    const message = "grades.cost is computed from the row's cost when the catalogue is published; leave it out";
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
    let lockOutput = "";
    try {
      execFileSync(process.execPath, [LOCK, dir, "--write"], { encoding: "utf8", stdio: "pipe" });
    } catch (err) {
      lockOutput = String((err as { stderr?: string }).stderr ?? "");
    }
    expect(lockOutput).toContain(message);
  });

  it("refuses a row that dispatches and chats but carries no grades", () => {
    const dir = copySources();
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    const provider = firstChatProvider(dir);
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as GateDoc;
    const row = doc.models.find((candidate) => candidate.api !== undefined && candidate.grades !== undefined);
    expect(row, "the first chat provider has a graded row").toBeDefined();
    delete row?.grades;
    fs.writeFileSync(file, JSON.stringify(doc));
    fs.writeFileSync(path.join(dir, "index.jsonc"), JSON.stringify({ ...index, revision: 100_000 }));
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`(${String(row?.id)}) dispatches but carries no grades`);
  });

  it("refuses a file the strict schema refuses", () => {
    const dir = copySources();
    const provider = firstChatProvider(dir);
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as { models: Array<Record<string, unknown>> };
    doc.models[0] = { ...doc.models[0], notAField: true };
    fs.writeFileSync(file, JSON.stringify(doc));
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('unknown field "notAField"');
  });

  // An account block with only fields added since the lenient read (70a49aa9e)
  // would be emptied by such a runtime, and one from before C6c refused the
  // empty block and kept its last good catalogue.
  it("refuses an account block that carries no field an older lenient runtime knows", () => {
    const dir = copySources();
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    const file = path.join(dir, `${index.providers[0]}.jsonc`);
    const doc = readJsonc(file) as GateDoc;
    doc.account = { plan: "oauth" };
    fs.writeFileSync(file, JSON.stringify(doc));
    raiseRevision(dir);
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(
      `${index.providers[0]}.account carries none of termsNote, billingNote, accountPlan`,
    );

    doc.account = { billingNote: "A note an older runtime reads.", plan: "oauth" };
    fs.writeFileSync(file, JSON.stringify(doc));
    raiseRevision(dir);
    expect(runCheck(dir).status).toBe(0);
  });

  // A runtime reading a hosted catalogue sets these aside (catalogue-lenient-read.test.ts).
  // The gate refuses every one of them, even under a raised revision, so a typo never ships.
  it.each([
    [
      "an unknown row field",
      (doc: GateDoc) => Object.assign(doc.models[0], { futureField: true }),
      'unknown field "futureField"',
    ],
    [
      "an unknown provider-level field",
      (doc: GateDoc) => Object.assign(doc, { futureSection: {} }),
      'unknown field "futureSection"',
    ],
    [
      "an unknown member of a known list",
      (doc: GateDoc) => Object.assign(doc.models[0], { input: [...(doc.models[0].input as string[]), "audio"] }),
      'not "audio"',
    ],
    [
      "an unknown value of a known single-value field",
      (doc: GateDoc) => Object.assign(doc.models[0], { api: "future-api" }),
      'not "future-api"',
    ],
    [
      "a grade outside 0 to 10",
      (doc: GateDoc) => Object.assign(doc.models[0], { grades: { power: 11, speed: 5 } }),
      "grades.power must be a whole number from 0 to 10",
    ],
  ])("refuses %s, which a runtime would set aside", (_label, change, message) => {
    const dir = copySources();
    const file = path.join(dir, `${firstChatProvider(dir)}.jsonc`);
    const doc = readJsonc(file) as GateDoc;
    change(doc);
    fs.writeFileSync(file, JSON.stringify(doc));
    raiseRevision(dir);
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain(message);
  });
});

type GateDoc = Record<string, unknown> & { models: Array<Record<string, unknown>> };

describe("the gate's retirement rule (--as-of)", () => {
  type Row = Record<string, unknown> & { id: string };
  type Doc = Record<string, unknown> & { models: Row[]; disabled: Row[] };
  const KINDS = ["speech", "transcription", "realtime", "embedding"] as const;

  /**
   * A copy of the catalogue with every shutdown date taken out, then one set on
   * the first provider's first row and on the first kind row found, so the
   * dates this test names are the only ones. The dates are far in the future
   * and fake, so no real row's release date can come after them.
   */
  function withShutdownDates(chatDate: string, kindDate: string): { dir: string; chat: string; kind: string } {
    const dir = copySources();
    const index = readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] };
    let chat = "";
    let kind = "";
    for (const provider of index.providers) {
      const file = path.join(dir, `${provider}.jsonc`);
      const doc = readJsonc(file) as Doc;
      const blocks = KINDS.flatMap((name) => {
        const block = doc[name] as { models: Row[]; disabled: Row[] } | undefined;
        return block ? [{ name, block }] : [];
      });
      for (const row of [
        ...doc.models,
        ...doc.disabled,
        ...blocks.flatMap(({ block }) => [...block.models, ...block.disabled]),
      ]) {
        delete row.retiresOn;
      }
      if (chat === "" && doc.models.length > 0) {
        doc.models[0].retiresOn = chatDate;
        chat = `${provider}/${doc.models[0].id}`;
      }
      const kindBlock = blocks.find(({ block }) => block.models.length > 0);
      if (kind === "" && kindBlock) {
        kindBlock.block.models[0].retiresOn = kindDate;
        kind = `${provider}.${kindBlock.name}/${kindBlock.block.models[0].id}`;
      }
      fs.writeFileSync(file, JSON.stringify(doc));
    }
    raiseRevision(dir);
    return { dir, chat, kind };
  }

  it("refuses a current row, chat or kind, on or past its shutdown date on the day it is given", () => {
    const { dir, chat, kind } = withShutdownDates("2099-06-15", "2099-07-01");
    const onTheDay = runCheck("--as-of", "2099-06-15", dir);
    expect(onTheDay.status).toBe(1);
    expect(onTheDay.output).toContain(
      `${chat} retires on 2099-06-15, on or before 2099-06-15, and is still a current row`,
    );
    expect(onTheDay.output).toContain(`::notice::${kind} retires on 2099-07-01`);

    const after = runCheck(`--as-of=2099-07-02`, dir);
    expect(after.status).toBe(1);
    expect(after.output).toContain(`${kind} retires on 2099-07-01, on or before 2099-07-02`);
  });

  it("passes a row retiring later, naming it when it is within 30 days", () => {
    const { dir, chat, kind } = withShutdownDates("2099-06-15", "2099-12-01");
    const soon = runCheck("--as-of", "2099-06-01", dir);
    expect(soon.status).toBe(0);
    expect(soon.output).toContain(`::notice::${chat} retires on 2099-06-15`);
    expect(soon.output).not.toContain(kind);
    const early = runCheck("--as-of", "2099-01-01", dir);
    expect(early.status).toBe(0);
    expect(early.output).not.toContain("::notice::");
  });

  it("checks no date at all without --as-of, so no calendar day turns the gate red", () => {
    const { dir } = withShutdownDates("2099-06-15", "2099-07-01");
    expect(runCheck(dir).status).toBe(0);
  });

  it("refuses an as-of that is not a date, or not on the calendar", () => {
    const dir = copySources();
    expect(runCheck("--as-of", "tomorrow", dir).status).toBe(2);
    expect(runCheck(dir, "--as-of").status).toBe(2);
    const invalid = runCheck("--as-of", "2099-02-30", dir);
    expect(invalid.status).toBe(1);
    expect(invalid.output).toContain("the as-of date must be a calendar date YYYY-MM-DD");
  });
});

describe("the gate on the naming fields", () => {
  type Doc = { models: Array<Record<string, unknown> & { id: string; recommended?: boolean }> };

  /** Each provider's recommended row, edited in place on a copy. The names are fake and never real model ids. */
  function editRecommended(dir: string, providers: string[], edit: (row: Record<string, unknown>) => void): void {
    for (const provider of providers) {
      const file = path.join(dir, `${provider}.jsonc`);
      const doc = readJsonc(file) as Doc;
      const row = doc.models.find((candidate) => candidate.recommended === true);
      if (!row) {
        throw new Error(`${provider} has no recommended row`);
      }
      edit(row);
      fs.writeFileSync(file, JSON.stringify(doc));
    }
  }

  const chatProviders = (dir: string): string[] =>
    (readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] }).providers.filter((provider) =>
      (readJsonc(path.join(dir, `${provider}.jsonc`)) as Doc).models.some((row) => row.recommended === true),
    );

  it("refuses an other id that leaves without a superseded, removed or disabled entry", () => {
    const dir = copySources();
    const [provider] = chatProviders(dir);
    editRecommended(dir, [provider], (row) => {
      row.otherIds = ["player-one-gate-spelling"];
    });
    raiseRevision(dir);
    const previous = legacyPublished(dir, 0);

    editRecommended(dir, [provider], (row) => {
      delete row.otherIds;
    });
    raiseRevision(dir);
    const result = runCheck(dir, previous);
    expect(result.status).toBe(1);
    expect(result.output).toContain(`${provider}/player-one-gate-spelling (an other id of`);

    // A superseded key of its own says where it went.
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file) as Doc & { superseded: Record<string, string> };
    const recommended = doc.models.find((row) => row.recommended === true)?.id ?? "";
    fs.writeFileSync(
      file,
      JSON.stringify({ ...doc, superseded: { ...doc.superseded, "player-one-gate-spelling": recommended } }),
    );
    raiseRevision(dir);
    expect(runCheck(dir, previous).status).toBe(0);
  });

  it("accepts a dropped row whose id is now a current row's other id", () => {
    const dir = copySources();
    // The first chat provider with a row that is neither its default, anyone's successor nor a family's reference.
    const index = readJsonc(path.join(dir, "index.jsonc")) as {
      providers: string[];
      families?: Record<string, { reference?: string }>;
    };
    const references = new Set(Object.values(index.families ?? {}).map((family) => family.reference));
    const inheritedTargets = new Set<string>();
    for (const provider of index.providers) {
      const doc = readJsonc(path.join(dir, `${provider}.jsonc`)) as {
        models?: Array<{ inheritsFrom?: string }>;
        disabled?: Array<{ inheritsFrom?: string }>;
      };
      for (const row of [...(doc.models ?? []), ...(doc.disabled ?? [])]) {
        if (typeof row.inheritsFrom === "string") {
          inheritedTargets.add(row.inheritsFrom);
        }
      }
    }
    const pick = chatProviders(dir)
      .map((provider) => {
        const doc = readJsonc(path.join(dir, `${provider}.jsonc`)) as Doc & { superseded: Record<string, string> };
        const successors = new Set(Object.values(doc.superseded));
        return {
          provider,
          doc,
          dropped: doc.models.find(
            (row) =>
              row.recommended !== true &&
              !successors.has(row.id) &&
              !references.has(`${provider}/${row.id}`) &&
              !inheritedTargets.has(`${provider}/${row.id}`),
          ),
        };
      })
      .find((candidate) => candidate.dropped !== undefined);
    if (!pick?.dropped) {
      throw new Error("no chat provider has a droppable row");
    }
    const { provider, doc, dropped } = pick;
    const file = path.join(dir, `${provider}.jsonc`);
    const previous = legacyPublished(dir, 0);
    const models = doc.models
      .filter((row) => row !== dropped)
      .map((row) => (row.recommended === true ? { ...row, otherIds: [dropped.id] } : row));
    fs.writeFileSync(file, JSON.stringify({ ...doc, models }));
    raiseRevision(dir);
    const result = runCheck(dir, previous);
    expect(result.output).not.toContain(`${provider}/${dropped.id} left the catalogue`);
    expect(result.status).toBe(0);
  });

  it("refuses one alias on two providers, as the runtime does", () => {
    const dir = copySources();
    const providers = chatProviders(dir).slice(0, 2);
    editRecommended(dir, providers, (row) => {
      row.alias = "player-one-gate-alias";
    });
    raiseRevision(dir);
    const result = runCheck(dir);
    expect(result.status).toBe(1);
    expect(result.output).toContain('the alias "player-one-gate-alias" is on both');
  });
});

describe("the gate against a published per-provider catalogue", () => {
  /** Publishes a catalogue source directory (the repository's by default) with a throwaway key, as the workflow would. */
  function publishedSite(source: string = catalogueSourceDir()): string {
    const keys = generateKeyPairSync("ed25519");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "models-gate-site-"));
    temps.push(work);
    const publicKey = path.join(work, "public-key.pem");
    fs.writeFileSync(publicKey, keys.publicKey.export({ type: "spki", format: "pem" }));
    execFileSync(process.execPath, [SIGN, source, path.join(work, "site")], {
      env: {
        ...process.env,
        MODELS_CATALOGUE_SIGNING_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        MODELS_CATALOGUE_PUBLIC_KEY: publicKey,
      },
      stdio: "pipe",
    });
    return path.join(work, "site", "models");
  }

  it("reads the published index and its provider files as the previous catalogue", () => {
    const previous = publishedSite();
    const same = runCheck(copySources(), previous);
    expect(same.status).toBe(1);
    expect(same.output).toContain("must be higher than the published");

    // The next revision clears the published news, as a provider commit does,
    // and moves it into the history: news carried over is the stale-news
    // rule's case, and an item dropped is the history rule's, both tested below.
    const bumped = copySources();
    clearNewsIntoHistory(bumped);
    expect(runCheck(bumped, previous).status).toBe(0);
  });

  it("refuses the published revision's news carried into a new revision, and passes a new item or none", () => {
    const withNews = copySources();
    const indexFile = path.join(withNews, "index.jsonc");
    const writeNews = (dir: string, news: string | null) => {
      const file = path.join(dir, "index.jsonc");
      fs.writeFileSync(file, JSON.stringify({ ...readJsonc(file), news }));
    };
    writeNews(withNews, "## Published news\n\nThis item is live.");
    raiseRevision(withNews);
    const publishedRevision = (readJsonc(indexFile) as { revision: number }).revision;
    const keys = generateKeyPairSync("ed25519");
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "models-gate-news-"));
    temps.push(work);
    const publicKey = path.join(work, "public-key.pem");
    fs.writeFileSync(publicKey, keys.publicKey.export({ type: "spki", format: "pem" }));
    execFileSync(process.execPath, [SIGN, withNews, path.join(work, "site")], {
      env: {
        ...process.env,
        MODELS_CATALOGUE_SIGNING_KEY: keys.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
        MODELS_CATALOGUE_PUBLIC_KEY: publicKey,
      },
      stdio: "pipe",
    });
    const previous = path.join(work, "site", "models");

    // The next revision, with the news left as it was.
    raiseRevision(withNews);
    const stale = runCheck(withNews, previous);
    expect(stale.status).toBe(1);
    expect(stale.output).toContain("the news is the published revision's news; set it to null or write a new item");
    expect(readJsonc(indexFile).news).toBe("## Published news\n\nThis item is live.");

    // Cleared without moving the published item into the history: refused,
    // or an instance that skipped that revision never sees it.
    writeNews(withNews, null);
    raiseRevision(withNews);
    const dropped = runCheck(withNews, previous);
    expect(dropped.status).toBe(1);
    expect(dropped.output).toMatch(/newsHistory drops the published news item of revision \d+; keep it/);

    // Unless this one publish passes --replace-news, as an operator's rewrite of the news does.
    const replaced = runCheck("--replace-news", withNews, previous);
    expect(replaced.status).toBe(0);
    expect(replaced.output).toMatch(/--replace-news: 1 published news item\(s\) dropped or rewritten, as asked/);

    // Moved into the history: passes, with no news or with a new item.
    // When history already holds NEWS_HISTORY_KEEP items, clearing news trims the oldest off the end.
    writeNews(withNews, "## Published news\n\nThis item is live.");
    clearNewsIntoHistory(withNews, publishedRevision);
    const afterClear = readJsonc(indexFile).newsHistory as Array<{ revision: number; text: string }>;
    expect(afterClear.length).toBeLessThanOrEqual(NEWS_HISTORY_KEEP);
    expect(afterClear[0]).toEqual({ revision: publishedRevision, text: "## Published news\n\nThis item is live." });
    expect(runCheck(withNews, previous).status).toBe(0);
    writeNews(withNews, "## Newer news\n\nA new item.");
    raiseRevision(withNews);
    expect(runCheck(withNews, previous).status).toBe(0);
  });

  it(`trims the oldest item only when ${NEWS_HISTORY_KEEP} items remain in newsHistory`, () => {
    const dir = copySources();
    const indexFile = path.join(dir, "index.jsonc");
    const index = readJsonc(indexFile) as {
      revision: number;
      newsHistory?: Array<{ revision: number; text: string }>;
    };
    const fullHistory = Array.from({ length: NEWS_HISTORY_KEEP }, (_, i) => ({
      revision: index.revision - 1 - i,
      text: `## News ${i + 1}\n\nPublished item ${i + 1}.`,
    }));
    const oldest = fullHistory[fullHistory.length - 1];
    fs.writeFileSync(indexFile, JSON.stringify({ ...index, news: null, newsHistory: fullHistory }));
    raiseRevision(dir);
    const previous = publishedSite(dir);

    // Dropping the oldest item when fewer than NEWS_HISTORY_KEEP remain is refused.
    const trimmedEarly = readJsonc(indexFile) as {
      revision: number;
      newsHistory: Array<{ revision: number; text: string }>;
    };
    fs.writeFileSync(
      indexFile,
      JSON.stringify({ ...trimmedEarly, newsHistory: trimmedEarly.newsHistory.slice(0, NEWS_HISTORY_KEEP - 1) }),
    );
    raiseRevision(dir);
    const refused = runCheck(dir, previous);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(
      `newsHistory drops the published news item of revision ${oldest.revision}; keep it`,
    );

    // Restoring all NEWS_HISTORY_KEEP items and clearing a newer published news item trims the oldest cleanly.
    const restored = readJsonc(indexFile);
    fs.writeFileSync(
      indexFile,
      JSON.stringify({ ...restored, news: "## Next news\n\nFreshly published.", newsHistory: fullHistory }),
    );
    raiseRevision(dir);
    const publishedRevision = (readJsonc(indexFile) as { revision: number }).revision;
    const previousWithNews = publishedSite(dir);

    clearNewsIntoHistory(dir, publishedRevision);
    const kept = readJsonc(indexFile).newsHistory as Array<{ revision: number; text: string }>;
    expect(kept).toHaveLength(NEWS_HISTORY_KEEP);
    expect(kept[0].revision).toBe(publishedRevision);
    expect(kept.some((item) => item.revision === oldest.revision)).toBe(false);
    expect(runCheck(dir, previousWithNews).status).toBe(0);
  });

  it("refuses a kind row that leaves without an entry in its own block, and passes one named there", () => {
    const dir = copySources();
    const provider = (readJsonc(path.join(dir, "index.jsonc")) as { providers: string[] }).providers[0];
    const file = path.join(dir, `${provider}.jsonc`);
    const doc = readJsonc(file);
    const voice = (id: string) => ({ id, name: `Gate ${id}`, price: { perMillionCharacters: 15 } });
    const speech = (models: unknown[], superseded: Record<string, string> = {}) => ({
      models,
      superseded,
      removed: [],
      disabled: [],
    });
    fs.writeFileSync(file, JSON.stringify({ ...doc, speech: speech([voice("gate-voice-a"), voice("gate-voice-b")]) }));
    // Clear any news into the history first, so the revisions below are about the rows alone.
    clearNewsIntoHistory(dir);
    const previous = publishedSite(dir);

    fs.writeFileSync(file, JSON.stringify({ ...doc, speech: speech([voice("gate-voice-b")]) }));
    raiseRevision(dir);
    const refused = runCheck(dir, previous);
    expect(refused.status).toBe(1);
    expect(refused.output).toContain(
      `${provider}/gate-voice-a (speech) left the catalogue without a superseded, removed or disabled entry in its speech block`,
    );

    // Saying where it went, in its own block, is enough.
    fs.writeFileSync(
      file,
      JSON.stringify({ ...doc, speech: speech([voice("gate-voice-b")], { "gate-voice-a": "gate-voice-b" }) }),
    );
    raiseRevision(dir);
    expect(runCheck(dir, previous).status).toBe(0);
  });

  it("refuses a published provider file that does not match its index", () => {
    const previous = publishedSite();
    const index = JSON.parse(fs.readFileSync(path.join(previous, "index.json"), "utf8")) as {
      providers: Array<{ url: string }>;
    };
    const victim = path.join(previous, index.providers[0].url);
    fs.writeFileSync(victim, `${fs.readFileSync(victim, "utf8")} `);
    const dir = copySources();
    raiseRevision(dir);
    const result = runCheck(dir, previous);
    expect(result.status).toBe(1);
    expect(result.output).toContain("does not match the published index's sha256");
  });
});
