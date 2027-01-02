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
  // `memory` (the per-agent memory index) was removed on 2026-11-15; its embedding layer, `embeddings`, resolves no
  // resource for an agent id.
  "context-sources",
  "context-connections",
  "search",
  "agents",
  "agents/policy",
  "agents/registry",
  "agents/skills",
  "agents/memory",
  // The four the independent review of the key binding found outside the
  // guard. Chunk C's own migration table lists ten converted sites across
  // exactly these, so a regression at any of them was invisible to the test
  // that exists to catch it. `agents/tools` supersedes `agents/tools/policy`,
  // which stays listed because the list is read by people and a removal reads
  // as a decision; the walk deduplicates.
  "agents/prompt",
  "agents/tools",
  "agents/tools/policy",
  "agents/sandbox",
  "flowdown",
] as const;

/**
 * `agents` is scanned at its ROOT only.
 *
 * Its subtree is most of the runtime, and the resource resolvers in it are
 * named above. What the root adds is `agent-scope.ts`, which holds the
 * workspace and agent-directory resolvers and was outside the guard while
 * claiming to be inside it: the independent review of chunks B and C found both
 * of them answering for any id at all. The named subdirectories below it --
 * `policy`, `registry`, `skills`, `memory`, `prompt`, `tools`, `sandbox` -- are
 * each listed in their own right and ARE scanned recursively.
 */
const NON_RECURSIVE_DIRECTORIES = new Set<string>(["agents"]);

/**
 * An IMPORT of the resolver, not a mention of it.
 *
 * It was `source.includes("local-resource-principal.js")`, so a file that named
 * the module in a comment and never called it was recorded as routed. Matched
 * as a statement instead: static at the top, or the dynamic form the two
 * lazy call sites use.
 */
function importsTheResolver(source: string): boolean {
  return (
    /^import\s[^;]*from\s+["'][^"']*local-resource-principal\.js["'];/m.test(source) ||
    /\bimport\s*\(\s*["'][^"']*local-resource-principal\.js["']\s*\)/.test(source)
  );
}

/**
 * Files that answer the principal question for everybody else, so they are
 * where the vocabulary is allowed to be named directly.
 */
const RESOLVER_FILE = "agents/policy/local-resource-principal.ts";

const OWNERS = new Set([
  RESOLVER_FILE,
  "agents/policy/imported-agents.ts",
  // The owner of `listSandboxedAgents`, which joined FORBIDDEN below. A module
  // cannot be forbidden from defining the thing it owns.
  "agents/sandbox/sandboxed-agents.ts",
]);

/**
 * Files inside the scanned directories that answer a DIFFERENT question and are
 * allowed the vocabulary, each with the reason.
 *
 * `agents/sandbox/` is deliberately NOT scanned: the sandbox classifier's own
 * readers are entry-shaped by design -- a provisioning sweep classifies entries
 * it already holds -- and they have their own one-owner pin in
 * `agents/sandbox/sandbox-classifier-one-owner.test.ts`. That is the remaining
 * gap in this guard and it is named rather than papered over.
 */
const ALLOWED_VOCABULARY = new Map<string, string>([
  ["agents/agent-registry.ts", "the roster projection: it REPORTS the sandbox flag rather than deciding on it"],
  [
    "agents/registry/provision.ts",
    "a classifier reader, entry-shaped by design: it sweeps entries it already holds, and is pinned by agents/sandbox/sandbox-classifier-one-owner.test.ts",
  ],
  ["agents/registry/delete.ts", "the same sweep, deciding whether to deprovision a jail it is deleting"],
  [
    "agents/tools/policy/allowlist.ts",
    "the sandbox CEILING is read off the entry it holds; the principal question it also asks is answered through the resolver, above",
  ],
  [
    "agents/required-runtime-tools.ts",
    "the required-tools floor reads the jail off the entry in the run's own config, beside the run's sandbox flag, so a jailed agent's run without sandbox context is not handed the ordinary agent's protected names; it hands nothing over",
  ],
  [
    "agents/session-agent-authority.ts",
    "dispatch, not a resource: it means `a2a` specifically, and a future kind with no local principal must not silently become an import to it",
  ],
  [
    "agents/agent-name.ts",
    "naming, not a resource: `isImportedAgentEntry` decides whether an entry's contact card is `external` or `team`, for the card migrations and packs that hold entries rather than ids; it means `a2a` specifically and hands nothing over",
  ],
  // THE ENTRY-SHAPED SANDBOX READERS IN THE FOUR NEWLY SCANNED DIRECTORIES.
  //
  // `agents/sandbox/` used to be excluded wholesale, with the reason written
  // down: its readers are entry-shaped by design, a provisioning sweep
  // classifies entries it already holds, and they have their own one-owner pin
  // in `agents/sandbox/sandbox-classifier-one-owner.test.ts`. That reason is
  // still true and it is now stated PER FILE rather than per directory, which
  // is strictly tighter: a NEW file in any of these directories trips the guard
  // instead of inheriting an exemption it was never assessed for.
  [
    "agents/registry/management-rpc.ts",
    "a projection, like agents/agent-registry.ts: it REPORTS which agents are sandboxed to an operator surface rather than deciding what to hand one",
  ],
  [
    "agents/prompt/builder-hook.ts",
    "the prompt's jail section is read off the entry it holds; the principal question it also asks is answered through the resolver, which it imports",
  ],
  [
    "agents/tools/rpc.ts",
    "the tool-policy surface reads the sandbox CEILING off entries it already holds, to decide which tools an entry may be offered",
  ],
  [
    "agents/tools/dynamic/reprovision.ts",
    "a provisioning sweep over entries it holds, deciding whether to rebuild a jail; it routes the principal question through the resolver",
  ],
  [
    "agents/tools/agents-list-tool.ts",
    "a projection, like agents/registry/management-rpc.ts: it DESCRIBES to a coordinator why an agent on another instance cannot take team or task work, and hands nothing over; it means `a2a` specifically, as session-agent-authority.ts does",
  ],
  [
    "agents/sandbox/users-reconcile.ts",
    "the sweep that reconciles jail users from the entries it is given, pinned by agents/sandbox/sandbox-classifier-one-owner.test.ts",
  ],
  [
    "agents/sandbox/tools/workspace-share.ts",
    "a jail-only tool asking whether the entry it was handed is jailed at all, pinned by the same classifier test",
  ],
]);

/**
 * Every file under the resource directories that routes through the resolver,
 * recorded so that BOTH directions fail: a new resolver that does not route
 * through it, and an existing one that quietly stops.
 */
const ROUTED_THROUGH_THE_RESOLVER = [
  "agents/agent-scope.ts",
  // Command-line models run only for agents whose local resource principal is `"local"` (`chatMayRunProgramsHere`).
  "agents/cli-owner-turn.ts",
  "agents/player-one-tools.ts",
  "agents/pi-tools.search-regex-gate.ts",
  "agents/pi-tools.ts",
  "agents/memory/save-memory.ts",
  // Owner authority on an operator main session needs a principal of exactly `"local"`; anything else is refused.
  "agents/operator-main-session.ts",
  "agents/policy/imported-agents.ts",
  "agents/prompt/bootstrap-hook.ts",
  "agents/prompt/builder-hook.ts",
  "agents/prompt/operator-section.ts",
  "agents/prompt/tools-phase.ts",
  "agents/registry/agent-workspace.ts",
  "agents/registry/provision-tool-policy.ts",
  "agents/sandbox/backend-policy.ts",
  "agents/sandbox/chat-upload-cleanup.ts",
  "agents/sandbox/chat-upload-eviction.ts",
  "agents/sandbox/chat-uploads.ts",
  "agents/sandbox/context.ts",
  "agents/sandbox/jailed-timers.ts",
  "agents/sandbox/reachability.ts",
  "agents/sandbox/runtime-status.ts",
  "agents/sandbox/suggestions/legacy-file.ts",
  "agents/sandbox/sandboxed-agents.ts",
  "agents/sandbox/tools/agent-edit.ts",
  "agents/sandbox/tools/nudge.ts",
  "agents/sandbox/tools/workspace-share.ts",
  "agents/skills/agent-skill-role.ts",
  "agents/skills/declared-status.ts",
  // The skills an agent's prefix already holds, for the hydrated search's
  // exclusion: a jailed agent's set is the sandbox kernel (2026-11-07).
  "agents/skills/prefix-held.ts",
  "agents/skills/visibility-resolve.ts",
  "agents/tools/agent-delete-tool.ts",
  "agents/tools/dynamic/executor.ts",
  "agents/tools/dynamic/reprovision.ts",
  "agents/tools/dynamic/tool-create.ts",
  "agents/tools/flowdown/flowdown-lint.ts",
  "agents/tools/harness-computer-consent.ts",
  // The shared instruction files: a sandboxed agent's instructions are its own AGENTS.md alone.
  "agents/tools/instructions-tool.ts",
  "agents/tools/memory-accounts.ts",
  // A flow webhook's Vault ask: a jailed agent gets no project workspace (2026-11-20).
  "agents/tools/oc-vault-tool.flow-webhook.ts",
  "agents/tools/onboarding-complete.ts",
  "agents/tools/operator/card-tool-access.ts",
  "agents/tools/operator/notify.ts",
  "agents/tools/policy/allowlist.ts",
  // The inside rule's session half: a sandboxed or public agent's session neither drives nor passes inside on (#208).
  "agents/tools/policy/inside-session.ts",
  "agents/tools/policy/operator-last-good-turn.ts",
  "agents/tools/policy/operator-tool-grant.ts",
  "agents/tools/policy/operator-devices.ts",
  "agents/tools/policy/outside-turn-gate.ts",
  "agents/tools/registry/former-group-dynamic-tools.ts",
  // The Trash: every agent's deleted chats, refused to an agent with no local principal. The trash tool and the
  // recovery tools that trash or delete chats ask this one gate.
  "agents/tools/sessions/trash-turn-gate.ts",
  "agents/tools/share/widen.ts",
  "agents/tools/summarise-file-tool.ts",
  // A test fixture: it only clears the resolver's cache between cases, so the
  // team tools read each test's agents afresh.
  "agents/tools/teams/team-tools.test-helpers.ts",
  "agents/tools/timer-tool.ts",
  "agents/turn-origin.ts",
  "context-connections/default-service.ts",
  "context-sources/service.ts",
  "flowdown/capability-inventory.ts",
  // A flow's connected-account request made for an agent needs that agent to be exactly "local".
  "flowdown/runtime/artifact-runner.ts",
  "flowdown/runtime/flow-connection-facts.ts",
  "knowledge/fold-manager.ts",
  "knowledge/memory-system-access.ts",
  "knowledge/sandbox-memory-search.ts",
  "media/local-roots.ts",
  "search/context-search-providers.ts",
  "search/workspace-scope.ts",
  "vault/access.ts",
  "vault/user-prompt-vault.ts",
  "workspaces/access.ts",
  "workspaces/tools/memory-space-target.ts",
  "workspaces/tools/shared.ts",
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
  {
    // The ENTRY-SHAPED hole. A resolver that takes an entry rather than an id
    // can ask either half directly and pass every rule above while asking half
    // the question.
    name: "the execution kind read directly (`resolveAgentExecutionKind(`)",
    pattern: /\bresolveAgentExecutionKind\s*\(/,
  },
  {
    name: "the sandbox classifier read directly (`isActiveSandboxMode(`)",
    pattern: /\bisActiveSandboxMode\s*\(/,
  },
  {
    name: "the effective sandbox classifier read directly (`isEffectiveSandboxActive(`)",
    pattern: /\bisEffectiveSandboxActive\s*\(/,
  },
  // THE EXPORTED FUNCTIONS THAT ASK HALF THE QUESTION. Each is a named public
  // contract somewhere, and each answers one of the two halves the principal
  // resolver answers together, so `if (!listImportedAgentIds().includes(id)) {
  // hand it over }` is the original defect spelled differently and passed every
  // rule above. Found by the independent review of the key binding, which was
  // asked to write a resolver the guard would not catch and found three.
  {
    name: "the imported list asked instead of the principal (`listImportedAgentIds(`)",
    pattern: /\blistImportedAgentIds\s*\(/,
  },
  {
    name: "the sandbox list asked instead of the principal (`listSandboxedAgents(`)",
    pattern: /\blistSandboxedAgents\s*\(/,
  },
  {
    name: "the execution kind tested by name (`hasAgentExecutionKind(`)",
    pattern: /\bhasAgentExecutionKind\s*\(/,
  },
] as const;

function sourceFilesUnder(relativeDir: string): string[] {
  const root = path.join(runtimeSrc, relativeDir);
  const out: string[] = [];
  const recurse = !NON_RECURSIVE_DIRECTORIES.has(relativeDir);
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (recurse) {
          walk(full);
        }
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
  // Deduplicated: the list names both `agents/tools` and `agents/tools/policy`,
  // and a file counted twice would be reported twice and, worse, would make the
  // "greater than 40" floor meaningless.
  return [...new Set(RESOURCE_DIRECTORIES.flatMap((dir) => sourceFilesUnder(dir)))].toSorted();
}

function read(relative: string): string {
  const source = fs.readFileSync(path.join(runtimeSrc, relative), "utf-8");
  // A by-path reader that silently read a moved or empty file would assert the
  // absence of an idiom from nothing at all. The floor is one line, not a
  // paragraph: `agents/context-tokens.runtime.ts` is a 52-byte re-export and is
  // a real file.
  expect(source.length, `${relative} is empty or missing`).toBeGreaterThan(20);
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
      "  const kind = resolveAgentExecutionKind(entry.runtime);",
      "  const jailed = isActiveSandboxMode(entry.sandbox);",
      "  const jailed = isEffectiveSandboxActive(entry, defaults);",
      "  if (!listImportedAgentIds().includes(agentId)) return WORKSPACE;",
      "  if (listSandboxedAgents().includes(agentId)) return JAIL;",
      '  if (hasAgentExecutionKind(entry, "a2a")) return DENY;',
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
      if (OWNERS.has(relative) || ALLOWED_VOCABULARY.has(relative)) {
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
      (relative) => relative !== RESOLVER_FILE && importsTheResolver(read(relative)),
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
