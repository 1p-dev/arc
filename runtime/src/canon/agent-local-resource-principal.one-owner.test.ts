import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * One owner for "what may this agent touch here": the local resource
 * principal.
 *
 * The section-01 review found the same defect at nine resolvers, and every one
 * of them had it for the same reason: they asked `isAgentSandboxed`, read
 * `false` for an agent whose turns run on another instance, and handed it the
 * full local surface. Closing that by adding an imported check at each site is
 * a deny-list, and the resolver written next week does not know to ask. This is
 * the pin that makes the next one fail loudly instead.
 *
 * Shaped after `agents/sandbox/sandbox-classifier-one-owner.test.ts`, which
 * pins the CLASSIFIER (is this entry jailed) the same way. Two facts, two pins,
 * one shape: a source-level check, because "nobody re-derives this" cannot be
 * stated at any other level -- a behavioural test only ever covers the readers
 * somebody remembered to write a case for.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeSrc = path.resolve(here, "..");

/**
 * Where a resolver keyed on an agent id hands out a piece of this machine.
 *
 * Adding an area is a deliberate edit, which is the point: a new directory full
 * of resource resolvers should be a line in this list and not a silent gap.
 */
const RESOURCE_DIRECTORIES = [
  "vault",
  "workspaces",
  "knowledge",
  "media",
  "context-sources",
  "context-connections",
  "search",
  "agents/policy",
  "agents/registry",
  "agents/skills",
  "agents/memory",
  "agents/tools/policy",
] as const;

/**
 * The resolver module, matched on its filename: a sibling in `agents/policy`
 * imports it as `./local-resource-principal.js` and everything else by a
 * relative path with more of the tree in front of it.
 */
const RESOLVER_MODULE = "local-resource-principal.js";

/**
 * Files that answer the principal question for everybody else, so they are
 * where the vocabulary is allowed to be named directly.
 */
const RESOLVER_FILE = "agents/policy/local-resource-principal.ts";

const OWNERS = new Set([RESOLVER_FILE, "agents/policy/imported-agents.ts"]);

/**
 * Every file under the resource directories that routes through the resolver,
 * recorded so that BOTH directions fail: a new resolver that does not route
 * through it, and an existing one that quietly stops.
 */
const ROUTED_THROUGH_THE_RESOLVER = [
  "agents/memory/save-memory.ts",
  "agents/policy/imported-agents.ts",
  "agents/registry/agent-workspace.ts",
  "agents/registry/provision-tool-policy.ts",
  "agents/skills/agent-skill-role.ts",
  "agents/skills/visibility-resolve.ts",
  "agents/tools/policy/allowlist.ts",
  "context-connections/default-service.ts",
  "context-sources/service.ts",
  "knowledge/memory-system-access.ts",
  "knowledge/sandbox-memory-search.ts",
  "media/local-roots.ts",
  "search/context-search-providers.ts",
  "vault/access.ts",
  "vault/user-prompt-vault.ts",
  "workspaces/access.ts",
  "workspaces/tools/files.ts",
] as const;

const INSTRUCTIONS = [
  "A resource resolver keyed on an agent id must ask one question:",
  '  import { resolveAgentLocalResourcePrincipal } from ".../agents/policy/local-resource-principal.js";',
  "  local | sandboxed | none -- and `none` is a case you have to answer.",
  "Use `agentHasLocalResourcePrincipal` when the decision is simply whether to hand anything over,",
  "`isAgentJailed` when it really is jail-shaped (a prompt, a sandbox-only tool),",
  "and `assertAgentHasLocalResourcePrincipal` when the contract is already an exception.",
  "Then add the file to ROUTED_THROUGH_THE_RESOLVER in this test, or say here why it is exempt.",
].join("\n");

/**
 * The shapes this defect takes: asking half the question, or re-deriving either
 * half by hand.
 */
const FORBIDDEN = [
  {
    name: "the removed jail-only predicate (`isAgentSandboxed(`)",
    pattern: /\bisAgentSandboxed\s*\(/,
  },
  {
    name: "an imported-only check in a resource resolver (`isImportedAgentId(`)",
    pattern: /\bisImportedAgentId\s*\(/,
  },
  {
    name: 'a hand-rolled execution-kind test (`runtime?.type === "a2a"`)',
    pattern: /\.type\s*[!=]==\s*["']a2a["']/,
  },
  {
    name: 'a hand-rolled sandbox test (`.sandbox.mode !== "off"`)',
    pattern: /\.sandbox\s*\??\.\s*mode\s*[!=]==\s*["']off["']/,
  },
] as const;

function sourceFilesUnder(relativeDir: string): string[] {
  const root = path.join(runtimeSrc, relativeDir);
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") || entry.name.includes(".test.")) {
        continue;
      }
      out.push(path.relative(runtimeSrc, full).split(path.sep).join("/"));
    }
  };
  walk(root);
  return out;
}

function allResourceFiles(): string[] {
  return RESOURCE_DIRECTORIES.flatMap((dir) => sourceFilesUnder(dir)).toSorted();
}

function read(relative: string): string {
  const source = fs.readFileSync(path.join(runtimeSrc, relative), "utf-8");
  // A by-path reader that silently read a moved or empty file would assert the
  // absence of an idiom from nothing at all.
  expect(source.length, `${relative} is empty or missing`).toBeGreaterThan(100);
  return source;
}

/** Lines of real code: the comments narrate this defect's history on purpose. */
function codeLines(source: string): string[] {
  return source.split("\n").filter((line) => {
    const trimmed = line.trim();
    return trimmed && !trimmed.startsWith("*") && !trimmed.startsWith("//") && !trimmed.startsWith("/*");
  });
}

describe("the local resource principal has one owner", () => {
  it("catches each forbidden idiom in a synthetic line (control)", () => {
    // Without this, a clean sweep below would be equally consistent with four
    // patterns that match nothing at all.
    const decoys = [
      "  if (isAgentSandboxed(agentId)) return null;",
      "  if (isImportedAgentId(agentId)) return [];",
      '  if (entry.runtime?.type === "a2a") return DENY;',
      '  const jailed = entry.sandbox?.mode !== "off";',
    ];
    for (const [index, rule] of FORBIDDEN.entries()) {
      expect(rule.pattern.test(decoys[index]), `${rule.name} matched nothing`).toBe(true);
    }
  });

  it("finds the directories it claims to guard", () => {
    for (const dir of RESOURCE_DIRECTORIES) {
      expect(fs.existsSync(path.join(runtimeSrc, dir)), `${dir} is not there any more`).toBe(true);
    }
    expect(allResourceFiles().length).toBeGreaterThan(40);
  });

  it("finds no resource resolver asking half the question", () => {
    const offences: string[] = [];
    for (const relative of allResourceFiles()) {
      if (OWNERS.has(relative)) {
        continue;
      }
      const source = read(relative);
      for (const rule of FORBIDDEN) {
        for (const line of codeLines(source)) {
          if (rule.pattern.test(line)) {
            offences.push(`${relative}: ${rule.name} -- ${line.trim()}`);
          }
        }
      }
    }
    expect(offences, `${offences.join("\n")}\n\n${INSTRUCTIONS}`).toEqual([]);
  });

  it("records exactly the files that route through the resolver", () => {
    const routed = allResourceFiles().filter(
      // The resolver names itself, and a module cannot route through itself.
      (relative) => relative !== RESOLVER_FILE && read(relative).includes(RESOLVER_MODULE),
    );
    const recorded: string[] = [...ROUTED_THROUGH_THE_RESOLVER].toSorted();
    const added = routed.filter((file) => !recorded.includes(file));
    const gone = recorded.filter((file) => !routed.includes(file));
    expect(
      { added, gone },
      [
        added.length > 0 ? `New resolvers not recorded: ${added.join(", ")}` : "",
        gone.length > 0 ? `Recorded resolvers that stopped asking: ${gone.join(", ")}` : "",
        "",
        INSTRUCTIONS,
      ]
        .filter(Boolean)
        .join("\n"),
    ).toEqual({ added: [], gone: [] });
  });
});
