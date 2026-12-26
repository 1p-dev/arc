import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A `teammate` start naming a model outside routing, by a manager inside an
 * arc the operator approved (teammate-outside-routing.ts): the manager's own
 * brief, handed down to it, counts as being told through the one gate, as it
 * does for its own `models(action=switch)`. The routing store, the gate and the
 * pin writer's arms are real; the arc, the session rows, the catalogue and the
 * start below the tool are stood in for.
 */

const SOL = "openai/gpt-6-sol";
const MANAGER = "agent:main:arc-manager";
const LEAD = "agent:main:arc-lead";

const arc = vi.hoisted(() => ({ approved: false, pins: [] as unknown[] }));

vi.mock("../../sessions/arc-approval.js", () => ({
  approvedArcOf: () => (arc.approved ? { arcKey: "agent:main:main", approvedAt: 1 } : null),
}));

vi.mock("../../gateway/session-utils.lookup.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../gateway/session-utils.lookup.js")>()),
  loadSessionEntry: (sessionKey: string) => ({ cfg: {}, canonicalKey: sessionKey, entry: { pins: arc.pins } }),
}));

vi.mock("../../sessions/session-subtree.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../sessions/session-subtree.js")>()),
  isSessionAncestor: ({ ancestorKey }: { ancestorKey: string }) => ancestorKey === LEAD,
}));

// The operator keeps GPT-6 Sol out of chat; every other model is routable.
vi.mock("../routing/chat-row-routability.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../routing/chat-row-routability.js")>()),
  readChatRowJudge: () => (row: { provider: string; model: string }) =>
    `${row.provider}/${row.model}` === SOL ? { routable: false, level: "model" } : { routable: true },
}));

vi.mock("../model-catalog.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../model-catalog.js")>()),
  loadModelCatalog: async () => [{ provider: "openai", id: "gpt-6-sol", name: "GPT-6 Sol" }],
}));

// Whether the accounts behind the model can bill; undefined, no account tells.
const billing = vi.hoisted(() => ({ canBill: undefined as boolean | undefined }));
vi.mock("../availability/known-can-bill.js", () => ({ knownCanBill: () => billing.canBill }));

// The start below the tool, reduced to the pin writer's two arms for an agent's pin
// (gateway/sessions-patch.ts): refused unless a grant lets it through, and the grant spent.
const starts = vi.hoisted(() => ({ fail: false, calls: 0 }));
vi.mock("../team-chat/runtime.js", async () => {
  const { resolveAgentNotRoutablePinRefusal, spendAgentNotRoutablePinGrant } = await import("../model-pin-approval.js");
  return {
    createAgentChatRuntime: () => async (input: { model?: string }) => {
      starts.calls += 1;
      if (starts.fail) {
        return { details: { status: "error", error: "label taken" } };
      }
      const [provider = "", model = ""] = (input.model ?? "").split("/");
      const refused =
        resolveAgentNotRoutablePinRefusal({ provider, model }) ??
        (spendAgentNotRoutablePinGrant({ provider, model }) ? null : { message: "grant already spent" });
      return refused
        ? { details: { status: "error", error: refused.message } }
        : { details: { status: "accepted", sessionKey: "agent:main:worker-1" } };
    },
  };
});

const { createTeammateTool } = await import("./teammate-tool.js");
const { closeRoutingStore, hasModelPinGrant, setAgentsMayAskOutsideRouting, setRoutingDbPathForTests } =
  await import("../routing/store.js");

let root = "";

function briefFrom(by: { operator: true } | { sessionKey: string }, text = "Workers run on GPT-6 Sol.") {
  return { id: `text:${Math.random().toString(16).slice(2, 10)}`, kind: "text", value: text, by, at: 1 };
}

async function startWorker(model = SOL) {
  const tool = createTeammateTool({ agentSessionKey: MANAGER, config: {} });
  const result = await tool.execute("start-worker", {
    action: "start",
    agentId: "main",
    title: "Review",
    message: "Review the module.",
    model,
  });
  return result.details as { status?: string; error?: string; warning?: string };
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "teammate-outside-routing-"));
  setRoutingDbPathForTests(path.join(root, "routing.db"));
  arc.approved = true;
  arc.pins = [briefFrom({ sessionKey: LEAD })];
  billing.canBill = undefined;
  starts.fail = false;
  starts.calls = 0;
});

afterEach(() => {
  closeRoutingStore();
  setRoutingDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

describe("a teammate start on a model outside routing, inside an arc the operator approved", () => {
  it("starts with no card when the brief handed down to the manager names the model, with the billing warning", async () => {
    setAgentsMayAskOutsideRouting(true);
    for (const pin of [briefFrom({ sessionKey: LEAD }), briefFrom({ operator: true }, "Use openai for the workers.")]) {
      arc.pins = [pin];
      const details = await startWorker();
      expect(details).toMatchObject({ status: "accepted" });
      expect(details.warning).toContain(`${SOL} is used only when picked`);
      expect(details.warning).toContain("the brief and directives pinned to you in an arc the operator approved");
      // The one grant was spent by the pin, and nothing is left open for another agent.
      expect(hasModelPinGrant(SOL)).toBe(false);
    }
  });

  it("warns of a bill unless no account behind the model can add to one", async () => {
    setAgentsMayAskOutsideRouting(true);
    expect((await startWorker()).warning).toContain("it may bill per use");
    billing.canBill = false;
    const { warning } = await startWorker();
    expect(warning).toContain(`${SOL} is used only when picked`);
    expect(warning).not.toMatch(/bill/);
  });

  it("asks when the arc is not approved, the brief does not name the model, or the manager pinned it itself", async () => {
    setAgentsMayAskOutsideRouting(true);
    const cases = [
      () => {
        arc.approved = false;
      },
      () => {
        arc.pins = [briefFrom({ sessionKey: LEAD }, "Workers review the module.")];
      },
      () => {
        arc.pins = [briefFrom({ sessionKey: MANAGER })];
      },
    ];
    for (const set of cases) {
      arc.approved = true;
      arc.pins = [briefFrom({ sessionKey: LEAD })];
      set();
      const details = await startWorker();
      expect(details.status).toBe("error");
      expect(details.error).toContain(`models(action=ask_pin, model="${SOL}"`);
      expect(details.warning).toBeUndefined();
      expect(hasModelPinGrant(SOL)).toBe(false);
    }
  });

  it("is refused with the switch off, whatever the brief says", async () => {
    setAgentsMayAskOutsideRouting(false);
    const details = await startWorker();
    expect(details.status).toBe("error");
    expect(details.error).toContain("no agent can choose it and no card can ask");
    expect(hasModelPinGrant(SOL)).toBe(false);
  });

  it("closes the grant when the start fails before it pins", async () => {
    setAgentsMayAskOutsideRouting(true);
    starts.fail = true;
    expect(await startWorker()).toMatchObject({ status: "error", error: "label taken" });
    expect(hasModelPinGrant(SOL)).toBe(false);
  });

  it("gives each of several starts at once its own grant", async () => {
    setAgentsMayAskOutsideRouting(true);
    const all = await Promise.all([startWorker(), startWorker(), startWorker()]);
    expect(all.map((details) => details.status)).toEqual(["accepted", "accepted", "accepted"]);
    expect(starts.calls).toBe(3);
  });

  it("leaves a routable model to the start untouched", async () => {
    setAgentsMayAskOutsideRouting(true);
    const details = await startWorker("openai/gpt-6-mini");
    expect(details).toMatchObject({ status: "accepted" });
    expect(details.warning).toBeUndefined();
  });
});
