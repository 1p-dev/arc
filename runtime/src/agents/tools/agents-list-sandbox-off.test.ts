import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../../config/config.js";
import { clearAgentProfileCache, loadAgentRegistry } from "../agent-registry.js";
import { createAgentsListTool } from "./agents-list-tool.js";

/**
 * `sandbox: {mode: "off"}` is Player One's explicit "this agent opts OUT of
 * sandboxing" marker, so it must classify EXACTLY like an absent sandbox key:
 * not sandboxed, and dispatchable.
 *
 * The registry restated the predicate as `!!entry.sandbox` (issue #649), which
 * is the presence of the key rather than its value, so an opted-out agent was
 * reported as sandboxed AND as not dispatchable -- and every coordinator
 * reading the roster was told it could not take delegated work. host.example.com's `main`
 * carried exactly that block (commit 4bc76147c, 2026-04-18).
 *
 * This is the WIRING pin the existing suites lack. `agents-list-tool.test.ts`
 * and `agents-list-dispatch-agreement.test.ts` both stubbed the registry with
 * the implementation's own `!!entry.sandbox`, so they agreed with the defect
 * by construction. Here the REAL `loadAgentRegistry` runs behind the REAL
 * tool; the only thing redirected is the state directory the profile reader
 * looks in, which is a filesystem boundary rather than a step of the logic
 * under test.
 */

let stateDir: string;
let env: NodeJS.ProcessEnv;

type SandboxVerdict = {
  id: string;
  sandbox: boolean;
  dispatchable: boolean;
  hasReason: boolean;
};

const SANDBOXED_REASON =
  "Sandboxed customer-facing agent: runs on a tight exclusive allowlist with no shell or workspace access, so internal work assigned to it fails immediately.";

/** One agent per shape the classifier has to separate. */
const cfg = {
  agents: {
    defaults: { subagents: { allowAgents: ["*"] } },
    list: [
      { id: "main", default: true },
      // No sandbox key at all -- the reference shape every opt-out must match.
      { id: "plain", name: "Plain" },
      // The three explicit opt-out spellings the shared classifier accepts.
      { id: "offblock", name: "Off block", sandbox: { mode: "off" } },
      { id: "noneblock", name: "None block", sandbox: { mode: "none" } },
      { id: "disabledblock", name: "Disabled block", sandbox: { mode: "disabled" } },
      // Legacy empty block: deliberately still ACTIVE, so an existing install
      // is never silently un-jailed. Kept as a control on the fix's blast
      // radius, not as an endorsement of the shape.
      { id: "emptyblock", name: "Empty block", sandbox: {} },
      // Genuinely sandboxing modes -- must be untouched by the fix.
      { id: "jailed", name: "Jailed", sandbox: { mode: "all" } },
      { id: "nonmain", name: "Non-main", sandbox: { mode: "non-main" } },
    ],
  },
} as unknown as PlayerOneConfig;

const AGENT_IDS = [
  "main",
  "plain",
  "offblock",
  "noneblock",
  "disabledblock",
  "emptyblock",
  "jailed",
  "nonmain",
] as const;

function readJsonResult(result: unknown): Record<string, unknown> {
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content ?? [];
  const text = content.find((entry) => entry.type === "text")?.text;
  if (!text) {
    throw new Error("agents_list returned no JSON text");
  }
  return JSON.parse(text) as Record<string, unknown>;
}

async function roster(): Promise<Map<string, SandboxVerdict>> {
  const tool = createAgentsListTool(
    { agentSessionKey: "agent:main:aa:1" },
    {
      loadConfig: () => cfg,
      // The real registry. Only the state dir is redirected.
      loadAgentRegistry: (config: PlayerOneConfig) => loadAgentRegistry(config, { env }),
      getSessionProjectId: () => "project-a",
      projectMembershipSet: () => new Set<string>(AGENT_IDS),
    },
  );
  const payload = readJsonResult(await tool.execute("test", {}));
  const agents = payload.agents as Array<{
    id: string;
    sandbox: boolean;
    dispatchable: boolean;
    notDispatchableReason?: string;
  }>;
  return new Map(
    agents.map((agent) => [
      agent.id,
      {
        id: agent.id,
        sandbox: agent.sandbox,
        dispatchable: agent.dispatchable,
        hasReason: agent.notDispatchableReason !== undefined,
      },
    ]),
  );
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "agents-list-sandbox-off-"));
  env = { PLAYER_ONE_STATE_DIR: stateDir, PLAYER_ONE_TEST_FAST: "1" };
  clearAgentProfileCache();
});

afterEach(() => {
  clearAgentProfileCache();
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("agents_list sandbox classification, through the real registry", () => {
  it("lists every fixture agent, so no shape is silently skipped", async () => {
    // Without this, a fixture the roster drops would make every verdict below
    // pass vacuously against a missing row.
    expect([...(await roster()).keys()].toSorted()).toEqual([...AGENT_IDS].toSorted());
  });

  it("classifies every sandbox shape, opt-outs included", async () => {
    const listed = await roster();
    // Written as one table so a failure names every shape that moved at once,
    // rather than stopping at the first.
    const actual = AGENT_IDS.map((id) => listed.get(id));
    const expected: SandboxVerdict[] = [
      { id: "main", sandbox: false, dispatchable: true, hasReason: false },
      { id: "plain", sandbox: false, dispatchable: true, hasReason: false },
      // THE PIN. Fails against the unfixed registry, which answers
      // {sandbox: true, dispatchable: false} for all three opt-out spellings.
      { id: "offblock", sandbox: false, dispatchable: true, hasReason: false },
      { id: "noneblock", sandbox: false, dispatchable: true, hasReason: false },
      { id: "disabledblock", sandbox: false, dispatchable: true, hasReason: false },
      // CONTROLS -- these pass with the fix reverted, so a green run here is
      // not evidence on its own that the pin above is being exercised.
      { id: "emptyblock", sandbox: true, dispatchable: false, hasReason: true },
      { id: "jailed", sandbox: true, dispatchable: false, hasReason: true },
      { id: "nonmain", sandbox: true, dispatchable: false, hasReason: true },
    ];
    expect(actual).toEqual(expected);
  });

  it("makes an explicit opt-out indistinguishable from an absent sandbox key", async () => {
    const listed = await roster();
    const plain = listed.get("plain");
    const offblock = listed.get("offblock");
    // The invariant in the issue, asserted directly rather than inferred from
    // two separate expectations that could both be wrong the same way.
    expect({ ...offblock, id: "plain" }).toEqual(plain);
  });

  it("still refuses a genuinely sandboxed agent, with the reason unchanged", async () => {
    const tool = createAgentsListTool(
      { agentSessionKey: "agent:main:aa:1" },
      {
        loadConfig: () => cfg,
        loadAgentRegistry: (config: PlayerOneConfig) => loadAgentRegistry(config, { env }),
        getSessionProjectId: () => "project-a",
        projectMembershipSet: () => new Set<string>(AGENT_IDS),
      },
    );
    const payload = readJsonResult(await tool.execute("test", {}));
    const jailed = (payload.agents as Array<Record<string, unknown>>).find((agent) => agent.id === "jailed");
    // The sentence is operator-visible text a coordinator acts on, so it is
    // pinned literally rather than by a substring.
    expect(jailed?.notDispatchableReason).toBe(SANDBOXED_REASON);
  });
});
