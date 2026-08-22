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
 * copying the real list out of the gateway would reintroduce exactly the defect
 * this closed, in a form that looks more correct than what was there before.
 */
describe("models.flushCaches reports a request, not a guess", () => {
  const source = read("plugin/src/tools/model-cache-flush.ts");

  it("names no cache in what it returns", () => {
    // The gateway's real list, for reference: any of these appearing as a
    // returned value means a copy has been reintroduced.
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
      "easy-models-disk-catalog",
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
 * The other half of the same fact: the gateway really does compute a list and
 * log it, so pointing at that log is a real remedy rather than a shrug.
 */
describe("the gateway is the one that knows", () => {
  it("computes cleared and failed, and logs them", () => {
    const cache = read("easyclaw/src/agents/model-provider-cache.ts");
    expect(cache).toContain("return { cleared, failed }");
    const runLoop = read("easyclaw/src/cli/gateway-cli/run-loop.ts");
    expect(runLoop).toContain("model/provider caches flushed");
    expect(runLoop).toContain("result.cleared.join");
  });
});
