import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isActiveSandboxMode, isEffectiveSandboxActive } from "./sandboxed-agents.js";

/**
 * One owner for "is this agent jailed": `isActiveSandboxMode`.
 *
 * The classification has now been restated by hand three times -- the plugin's
 * provisioning sweep (fixed 2026-04-18, 4bc76147c), the runtime registry
 * (issue #649) and the workspace-share gate -- and every restatement made the
 * same mistake, reading the PRESENCE of the `sandbox` key instead of its
 * value. `sandbox: {mode: "off"}` is the explicit opt-OUT marker, so presence
 * and value disagree on exactly the agents an operator has deliberately taken
 * out of the jail.
 *
 * The behavioural pins live beside each reader. This one pins the CLASS: the
 * readers that classify an agent entry hold no predicate of their own. It is a
 * source-level pin because that is the only level at which "nobody re-derives
 * this" can be stated at all -- a behavioural test can only ever cover the
 * readers someone remembered to write a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const gatewaySrc = path.resolve(here, "../..");

/** Every reader that decides whether an agent entry is jailed. */
const CLASSIFYING_READERS = [
  "agents/agent-registry.ts",
  "agents/registry/provision.ts",
  "agents/registry/delete.ts",
  "agents/prompt/builder-hook.ts",
  "agents/sandbox/tools/workspace-share.ts",
  "agents/sandbox/users-reconcile.ts",
  "agents/tools/rpc.ts",
  "agents/tools/policy/allowlist.ts",
  "agents/tools/dynamic/reprovision.ts",
  "agents/required-runtime-tools.ts",
  "permission-requests/host.ts",
] as const;

/**
 * The hand-rolled shapes this defect has actually taken, as source patterns.
 * Each one is a way of asking about the sandbox block that is not a call to
 * the shared classifier.
 */
const FORBIDDEN = [
  {
    name: "presence as truth (`!!entry.sandbox`)",
    pattern: /!!\s*[A-Za-z_$][\w$]*\??\.sandbox\b(?!\s*\??\.)/,
  },
  {
    name: "presence as a guard (`if (!entry.sandbox)`)",
    pattern: /(?:if\s*\(|\|\||&&|^\s*)!\s*[A-Za-z_$][\w$]*\??\.sandbox\b(?!\s*\??\.)/m,
  },
  {
    name: 'a locally rewritten mode test (`.sandbox.mode !== "off"`)',
    pattern: /\.sandbox\s*\??\.\s*mode\s*!==\s*["']off["']/,
  },
  {
    name: "entry-only sandbox check ignoring defaults (`isActiveSandboxMode(entry.sandbox)`)",
    pattern: /\bisActiveSandboxMode\s*\(/,
  },
] as const;

function readReader(relative: string): string {
  const file = path.join(gatewaySrc, relative);
  const source = fs.readFileSync(file, "utf-8");
  // A by-path reader that silently reads an empty or moved file would assert
  // the absence of an idiom from nothing at all.
  expect(source.length, `${relative} is empty or missing`).toBeGreaterThan(200);
  return source;
}

describe("the sandbox classifier has one owner", () => {
  it("catches each forbidden idiom in a synthetic line", () => {
    // The positive control. Without it a clean sweep below would be equally
    // consistent with three patterns that match nothing at all.
    const decoys = [
      "    sandbox: !!entry.sandbox,",
      "      if (!entry.sandbox) return err('not_sandboxed', 'no');",
      '    agentEntry?.sandbox?.mode !== "off"',
      "    const isSandbox = isActiveSandboxMode(entry.sandbox);",
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
  });

  it("finds no reader carrying its own predicate", () => {
    const offences: string[] = [];
    for (const relative of CLASSIFYING_READERS) {
      const source = readReader(relative);
      for (const rule of FORBIDDEN) {
        for (const line of source.split("\n")) {
          // Comments narrate the history of this defect on purpose.
          if (line.trim().startsWith("*") || line.trim().startsWith("//")) {
            continue;
          }
          if (rule.pattern.test(line)) {
            offences.push(`${relative}: ${rule.name} -- ${line.trim()}`);
          }
        }
      }
    }
    expect(offences).toEqual([]);
  });

  it("keeps every classifying reader importing the shared effective-mode predicate", () => {
    const missing = CLASSIFYING_READERS.filter(
      (relative) => !readReader(relative).includes("isEffectiveSandboxActive"),
    );
    expect(missing).toEqual([]);
  });

  it("isEffectiveSandboxActive inherits agents.defaults.sandbox when an entry omits mode", () => {
    expect(isEffectiveSandboxActive({ sandbox: {} }, { mode: "all" })).toBe(true);
    expect(isEffectiveSandboxActive({ sandbox: { uploadQuotaMb: 128 } }, { mode: "all" })).toBe(true);
    expect(isEffectiveSandboxActive({}, { mode: "all" })).toBe(true);
    expect(isEffectiveSandboxActive({ sandbox: { mode: "off" } }, { mode: "all" })).toBe(false);
    expect(isEffectiveSandboxActive({ sandbox: {} }, { uploadQuotaMb: 512 })).toBe(false);
  });
});

describe("what the shared predicate does with values outside the schema", () => {
  /**
   * DELIBERATE, unchanged by the #649 fix. The config schema types `mode` as
   * the literal union "off" | "non-main" | "all", so nothing below is
   * reachable through a validated write path -- but three readers parse the
   * config file raw, so the answers are pinned rather than assumed.
   */
  it("treats an unrecognised string mode as sandboxed, failing closed", () => {
    // A typo ("al" for "all") keeps the jail rather than silently opening it.
    expect(isActiveSandboxMode({ mode: "al" })).toBe(true);
    expect(isActiveSandboxMode({ mode: "Off" })).toBe(true);
  });

  it("treats a sandbox block without a mode as NOT sandboxed, matching the runtime", () => {
    // The runtime resolves missing `mode` to `"off"`, so a block with no mode
    // (legacy `{}`, `{ uploadQuotaMb }`, or `{ backend: "ssh" }` omitting mode)
    // must not classify as sandboxed.
    expect(isActiveSandboxMode({})).toBe(false);
    expect(isActiveSandboxMode({ uploadQuotaMb: 512 })).toBe(false);
    expect(isActiveSandboxMode({ backend: "ssh", ssh: { target: "oc-test@localhost:22" } })).toBe(false);
    expect(isActiveSandboxMode({ mode: "" })).toBe(false);
  });

  it("treats a non-object or non-string mode as NOT sandboxed", () => {
    // The one fail-OPEN corner, kept as shipped since 2026-04-18 rather than
    // changed under a bug fix: neither shape survives config validation, and
    // flipping them would jail agents on configs nobody has been shown to
    // hold. Recorded on #649 as a separate decision, not silently altered.
    expect(isActiveSandboxMode(true)).toBe(false);
    expect(isActiveSandboxMode({ mode: 1 })).toBe(false);
  });
});
