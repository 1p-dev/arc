import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

/**
 * #581. `models.flushCaches` answered with a hardcoded cache list that had
 * drifted three missing and one wrong. It now reports that a flush was
 * REQUESTED and names none, because any list here is a prediction: the signal
 * is delivered on a later tick, so nothing has been cleared when the call
 * returns, and it fans out to handlers no single caller can see.
 *
 * These assert the two halves that a well-meaning "fix" would undo — someone
 * copying the real list out of the runtime would reintroduce exactly the defect
 * this closed, in a form that looks more correct than what was there before.
 */
describe("models.flushCaches reports a request, not a guess", () => {
  const source = read("runtime/src/agents/tools/model-cache-flush.ts");

  it("names no cache in what it returns", () => {
    // Names that must never appear in returned data. Nine are what the runtime
    // really clears; `player-one-models-disk-catalog` is in the list precisely because
    // it names NOTHING -- it was in the old constant from the start (e7733fca6)
    // and corresponds to no cache anywhere, so its reappearance means the
    // constant came back rather than that someone consulted the runtime.
    const gatewayCaches = [
      "auth-profile-snapshots",
      "cli-credentials",
      "model-catalog",
      "provider-runtime-hooks",
      "plugin-manifest-registry",
      "model-pricing",
      "chutes-models",
      "opencode-zen-models",
      "image-model-discovery",
      "providers-store-open",
      "player-one-models-disk-catalog",
    ];
    // Comments may discuss them; the code must not return them. Strip block and
    // line comments before looking, so the explanation of the defect does not
    // read as the defect.
    const code = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/^\s*\/\/.*$/gm, "");
    for (const cache of gatewayCaches) {
      expect(code, `${cache} must not be named in returned data`).not.toContain(`"${cache}"`);
    }
  });

  it("returns the requested status from the one place that raises the signal", () => {
    // `flush`, not `status`: the agent-tool envelope carries its own
    // `status: "ok"` and a spread would overwrite it — caught by typecheck
    // (TS2783) before it could ship, and pinned here so it stays caught.
    expect(source).toContain('flush: "requested"');
    expect(source).toContain('status: "ok"');
    expect(source).toContain('process.kill(process.pid, "SIGUSR2")');
  });

  it("points the caller at the gateway log rather than promising a list", () => {
    // The agent-facing description is the half that reaches customers, and it
    // promised "the list of caches cleared" while returning a constant.
    expect(source).not.toContain("Returns the list of caches cleared");
    expect(source).toContain("model/provider caches flushed");
  });
});

/**
 * The behavioural half. The tests above read the file, so they survive nothing
 * that moves the string; this one calls the tool and looks at what a caller
 * actually receives.
 */
describe("the tool's return value names no cache", () => {
  it("answers ok + requested, and nothing cache-shaped", async () => {
    const { createFlushModelCachesTool } = await import(
      "../../runtime/src/agents/tools/model-cache-flush.js"
    );
    // The tool raises SIGUSR2 on this very process. Node's default action for
    // SIGUSR2 starts the inspector, so register a listener first: with one
    // attached the default is not taken, and the signal is a no-op here.
    const swallow = () => {};
    process.on("SIGUSR2", swallow);
    try {
      const result = (await createFlushModelCachesTool().execute("t1", {})) as Record<
        string,
        unknown
      >;
      expect(result.status).toBe("ok");
      expect(result.flush).toBe("requested");
      expect(result.signal).toBe("SIGUSR2");
      expect("caches" in result).toBe(false);

      // Nothing anywhere in the payload may look like a cache name -- a nested
      // or renamed field would slip past a key check.
      const payload = JSON.stringify(result);
      for (const cache of ["auth-profile-snapshots", "model-catalog", "cli-credentials"]) {
        expect(payload, `${cache} must not reach the caller`).not.toContain(cache);
      }
    } finally {
      process.off("SIGUSR2", swallow);
    }
  });
});

/**
 * The other half of the same fact: the runtime really does compute a list and
 * log it, so pointing at that log is a real remedy rather than a shrug.
 */
describe("the gateway is the one that knows", () => {
  it("computes cleared and failed, and logs them", () => {
    const cache = read("runtime/src/agents/model-provider-cache.ts");
    expect(cache).toContain("return { cleared, failed }");
    const runLoop = read("runtime/src/cli/gateway-cli/run-loop.ts");
    expect(runLoop).toContain("model/provider caches flushed");
    expect(runLoop).toContain("result.cleared.join");
  });
});
