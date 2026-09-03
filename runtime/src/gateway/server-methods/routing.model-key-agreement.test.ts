/**
 * What the ignore WRITER stores must be what a reader looks up (#491).
 *
 * `routing.model.setIgnored` used to build its key by raw concatenation while
 * every reader -- the router's chain compilation and the availability
 * annotation -- built it idempotently via `modelKey`. They agree for every model
 * in the curated catalogue and disagree for one class: a model whose id already
 * begins with its own provider followed by a slash. For that class the operator's
 * ignore landed under `p/p/x` while the reader asked for `p/x`, so the row was
 * never matched, the model was never dropped, and nothing errored.
 *
 * This drives the real runtime handler against a real routing store and asserts
 * the stored key equals the reader's spelling. A unit test over the two
 * derivations does NOT cover this: it passes with the writer back on raw
 * concatenation, because it never reaches the writer.
 *
 * Nor does checking through `readOperatorIgnoredModelKeys()`. That reader
 * normalises on read to rescue rows an older build stored doubled, so it masks
 * a writer that is still concatenating -- the two halves of the fix overlap.
 * The self-prefixed case below therefore asserts on the RAW table row. Verified
 * by mutation: restore the template literal at the handler and it goes red.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { modelKey } from "../../agents/model-key.js";
import {
  closeRoutingStore,
  readOperatorIgnoredModelKeys,
  readUnavailableModelKeys,
  setRoutingDbPathForTests,
} from "../../agents/routing/store.js";
import { routingHandlers } from "./routing.js";

async function setIgnored(rawModelKey: string, ignored: boolean): Promise<boolean> {
  const respond = vi.fn();
  await routingHandlers["routing.model.setIgnored"]({
    params: { modelKey: rawModelKey, ignored },
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method: "routing.model.setIgnored" },
    isWebchatConnect: () => false,
  } as never);
  const [ok] = (respond.mock.calls[0] ?? []) as [boolean?];
  return ok === true;
}

describe("routing.model.setIgnored stores the key readers look up", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "routing-model-key-"));
    setRoutingDbPathForTests(path.join(root, "routing.db"));
  });

  afterEach(() => {
    closeRoutingStore();
    setRoutingDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("stores an ordinary model under its plain key, as it always did", async () => {
    expect(await setIgnored("openai/gpt-test-z", true)).toBe(true);
    expect(readOperatorIgnoredModelKeys()).toContain(modelKey("openai", "gpt-test-z"));
  });

  it("stores a SELF-PREFIXED model under the key the reader asks for", async () => {
    // The #491 class, and the assertion that fails against raw concatenation:
    // the writer receives "p/p/x" from a UI that joined provider and id, and
    // must collapse it to "p/x", which is what modelKey(provider, id) returns.
    expect(await setIgnored("p/p/x", true)).toBe(true);

    const whatTheReaderAsksFor = modelKey("p", "p/x");
    expect(whatTheReaderAsksFor).toBe("p/x");

    // Assert on the RAW row, not through readOperatorIgnoredModelKeys(). That
    // reader normalises on read to rescue rows an older build stored doubled,
    // and it would mask a writer that is still concatenating -- the two fixes
    // overlap, so checking the writer through the normalising reader cannot go
    // red. readUnavailableModelKeys() is the unnormalised view of the table.
    const rawRows = readUnavailableModelKeys();
    expect(rawRows).toContain(whatTheReaderAsksFor);
    expect(rawRows).not.toContain("p/p/x");

    // And it is visible to the reader, which is the point of storing it.
    expect(readOperatorIgnoredModelKeys()).toContain(whatTheReaderAsksFor);
  });

  it("leaves the curated catalogue's one slashed id alone", async () => {
    // fal-ai/ is not fal/, so this keeps its provider prefix. A fix that
    // over-collapsed would silently re-key a shipped model.
    expect(await setIgnored("fal/fal-ai/flux/dev", true)).toBe(true);
    expect(readOperatorIgnoredModelKeys()).toContain("fal/fal-ai/flux/dev");
  });

  it("clears a self-prefixed ignore that an older build stored doubled", async () => {
    // The migration path, exercised rather than asserted: a row written by a
    // pre-fix build is read back collapsed, so unignoring through the current
    // writer finds and removes it instead of leaving it stranded.
    expect(await setIgnored("p/p/x", true)).toBe(true);
    expect(readOperatorIgnoredModelKeys()).toContain("p/x");

    expect(await setIgnored("p/p/x", false)).toBe(true);
    expect(readOperatorIgnoredModelKeys()).not.toContain("p/x");
  });

  it("collapses a row an older build stored doubled, for EVERY reader", async () => {
    // The migration half, and the reason it is a migration rather than a
    // normalising read: this table has four readers that do not share an
    // accessor. Normalising one of them fixed only its callers -- the
    // availability annotation reads readUnavailableModels() and kept missing
    // these rows, which live verification on mai caught and the unit tests did
    // not. Fixing the data fixes every reader at once.
    //
    // Write the pre-fix row exactly as the old writer would have, behind the
    // store's back, then reopen so the migration runs.
    const { DatabaseSync } = await import("node:sqlite");
    // Open once so the schema exists, then write behind the store's back.
    readUnavailableModelKeys();
    closeRoutingStore();
    const raw = new DatabaseSync(path.join(root, "routing.db"));
    raw
      .prepare(
        `INSERT INTO routing_unavailable (model_key, reason, catalog_signature, created_at)
       VALUES ('p/p/x', 'operator_ignored', '', 1)`,
      )
      .run();
    // Force the migration to re-run on the next open.
    raw.prepare(`DELETE FROM routing_settings WHERE key = 'schema_version'`).run();
    raw.close();

    // Reopening runs migrate(), which collapses the key.
    expect(readUnavailableModelKeys()).toContain("p/x");
    expect(readUnavailableModelKeys()).not.toContain("p/p/x");
    // And it is visible as an operator ignore, not merely present.
    expect(readOperatorIgnoredModelKeys()).toContain("p/x");
  });

  it("keeps the correct row when a doubled one collapses onto it", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    readUnavailableModelKeys();
    closeRoutingStore();
    const raw = new DatabaseSync(path.join(root, "routing.db"));
    for (const key of ["p/x", "p/p/x"]) {
      raw
        .prepare(
          `INSERT INTO routing_unavailable (model_key, reason, catalog_signature, created_at)
         VALUES (?, 'operator_ignored', '', 1)`,
        )
        .run(key);
    }
    raw.prepare(`DELETE FROM routing_settings WHERE key = 'schema_version'`).run();
    raw.close();

    // The collapse must not violate the primary key or drop the good row.
    const keys = readUnavailableModelKeys();
    expect(keys).toContain("p/x");
    expect(keys).not.toContain("p/p/x");
  });

  it("still rejects a reference with no model half", async () => {
    // Normalisation must not have turned a malformed request into a stored row.
    expect(await setIgnored("noslash", true)).toBe(false);
    expect(readOperatorIgnoredModelKeys().size).toBe(0);
  });
});
