/**
 * ONE WAY OUT OF `src/a2a`, enforced over the source text.
 *
 * WHY A TEXT TEST AND NOT A TYPE. Nothing in the type system stops a new
 * module calling `fetch(...)`, `http.request` or `fetchWithSsrFGuard`
 * directly, and nothing in `oxlint`'s configuration here restricts a global or
 * an import. The independent review found the gap by looking, and found that
 * a second call site had ALREADY appeared while the module header said "THE
 * ONE WAY OUT": `profile/fetch.ts` reached the guard itself, which reused the
 * policy and so was not a hole, but skipped the whole-origin pin, the typed
 * refusal and the redacted audit line. It is folded onto the owner now, and
 * this is what keeps the next one from arriving unnoticed.
 *
 * It fails LOUDLY and names the file and the line, because the remedy is a
 * sentence: call `createA2aGuardedFetch` from `outbound-fetch.ts`, or, if a
 * new surface genuinely needs the guard directly, add it here deliberately
 * with the reason.
 */

import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const A2A_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * The owner, and nothing else.
 *
 * A test file may reach for any of it: a test that proves the guard refuses an
 * address has to stand a real server up and, in two cases, call the guard's
 * own resolver. The rule is about production modules.
 */
const ALLOWED = new Set(["outbound-fetch.ts"]);

/** Ways out of the process, as they would actually be written. */
const FORBIDDEN: Array<{ pattern: RegExp; what: string }> = [
  { pattern: /(?<![.\w])fetch\s*\(/, what: "a bare fetch(" },
  { pattern: /fetchWithSsrFGuard\s*\(/, what: "a second fetchWithSsrFGuard call site" },
  {
    pattern: /resolveProxyFetchFromEnv\s*\(/,
    what: "resolveProxyFetchFromEnv (it replaces the guard's pinned dispatcher)",
  },
  { pattern: /\b(?:https?)\.request\s*\(/, what: "http.request / https.request" },
  { pattern: /from\s+["']undici["']/, what: "an undici import" },
];

/** Lines that only NAME one of these, rather than calling it. */
function isProse(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.startsWith("*") || trimmed.startsWith("//") || trimmed.startsWith("/*");
}

async function productionFiles(dir: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...(await productionFiles(full)));
      continue;
    }
    if (!entry.name.endsWith(".ts")) {
      continue;
    }
    if (entry.name.includes(".test.") || entry.name.includes(".test-helpers.")) {
      continue;
    }
    found.push(full);
  }
  return found;
}

describe("every outbound call under src/a2a goes through the one owner", () => {
  it("finds no second way out", async () => {
    const offences: string[] = [];
    for (const file of await productionFiles(A2A_DIR)) {
      if (ALLOWED.has(path.basename(file))) {
        continue;
      }
      const lines = (await readFile(file, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (isProse(line)) {
          return;
        }
        for (const { pattern, what } of FORBIDDEN) {
          if (pattern.test(line)) {
            offences.push(`${path.relative(A2A_DIR, file)}:${index + 1} ${what}: ${line.trim()}`);
          }
        }
      });
    }
    expect(
      offences,
      `Outbound calls in src/a2a go through createA2aGuardedFetch (outbound-fetch.ts), which pins the whole ` +
        `origin, refuses redirects, caps the body and keeps the share token out of the audit line. ` +
        `Found:\n${offences.join("\n")}`,
    ).toEqual([]);
  });

  it("keeps card discovery on the guard, which the SDK will silently take off it", async () => {
    // `ClientFactory` DEFAULTS its `cardResolver` to a module-level singleton
    // built with no options, permanently bound to the global fetch; every one
    // of the SDK's transports has the same `?? fetch` fallback. Omit the
    // argument and card discovery leaves the guard, leaves the per-request
    // grant recheck and leaves the failure classifier, and every test stays
    // green -- `sdk-pin.test.ts` pins the SDK's version, not the wiring.
    // A text pin, because there is nothing at runtime to ask.
    const client = await readFile(path.join(A2A_DIR, "transport", "client.ts"), "utf8");
    const factory = client.slice(client.indexOf("new sdk.ClientFactory("));
    const constructed = factory.slice(0, factory.indexOf("});"));
    expect(constructed, "the client factory must be given an explicit cardResolver").toContain("cardResolver:");
    expect(constructed, "the JSON-RPC transport must be given an explicit fetchImpl").toContain("fetchImpl:");
  });

  it("can see an offence when there is one", async () => {
    // THE INSTRUMENT'S OWN CONTROL. A scanner that returns nothing because it
    // walked an empty list reads exactly like a clean tree, and this file is
    // the only thing standing between a new bare fetch and a silent hole.
    const files = await productionFiles(A2A_DIR);
    expect(files.length).toBeGreaterThan(30);
    const sample = "  const response = await fetch(url);";
    expect(FORBIDDEN.some(({ pattern }) => pattern.test(sample))).toBe(true);
    // And it does not fire on the things that merely look like it.
    for (const innocent of [
      "  const signedFetch = createA2aSignedFetch({ identity });",
      '  return await params.fetchImpl(params.url, { method: "POST" });',
      "  const guarded = createA2aGuardedFetch({ destination, caps });",
    ]) {
      expect(
        FORBIDDEN.some(({ pattern }) => pattern.test(innocent)),
        innocent,
      ).toBe(false);
    }
  });
});
