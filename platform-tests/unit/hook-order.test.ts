/**
 * Plugin-migration chunk 22: the ORDER of the typed hooks per event, pinned
 * from the plugin graph before the three prompt hooks register from core.
 *
 * The runtime's hook runner sorts a hook name's registrations by priority,
 * stable, and every registration here carries none, so the order the
 * installers register in IS the order the runner runs. `install.ts`
 * calls the installers in a fixed sequence (pinned by
 * prompt-hooks-registration.test.ts); this file drives those installers with
 * a recording api in that sequence and pins, per event, the owners in order.
 * Since THE FLIP (chunk 23) every installer here is called by
 * runtime/src/gateway/player-one-registrations/install.ts (its hook replays are
 * PREPENDED to the core list, so they still lead the trio), and
 * core-registrations.test.ts pins that the runner's per-event order equals
 * the lists here.
 *
 * The Flow Runtime dispatcher's `before_message_write` observer is the one
 * registration not driven here: `startDispatcher` starts timers and sweeps.
 * Its position is pinned from the source: it registers between the
 * unattended-promise guard and the session-index hooks.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { installAgentBootstrapHook } from "../../runtime/src/agents/prompt/bootstrap-hook.js";
import { installUnattendedPromiseGuard } from "../../runtime/src/gateway/player-one-registrations/unattended-promise-guard.js";
import { installSilentExitReminderHook } from "../../runtime/src/gateway/player-one-registrations/silent-exit-reminder.js";
import { installWorkerLedgerHooks } from "../../runtime/src/jobs/orchestrator/worker-ledger-hooks.js";
import { installLlmCaptureHooks } from "../../runtime/src/sessions/llm-capture-hooks.js";
import { installPassthroughHook } from "../../runtime/src/gateway/passthrough-hooks.js";
import { installSessionIndexHooks } from "../../runtime/src/sessions/session-index-hooks.js";
import { installAssistantImagesHook } from "../../runtime/src/sessions/assistant-images-hooks.js";
import { installPromptBuilderHook } from "../../runtime/src/agents/prompt/builder-hook.js";

type Registration = { event: string; owner: string; kind: "typed" | "legacy" };

/** The hook-registering installers, in install.ts's call order. */
const INSTALLERS: Array<[owner: string, install: (api: unknown) => void]> = [
  ["agent-bootstrap", installAgentBootstrapHook as (api: unknown) => void],
  ["unattended-promise-guard", installUnattendedPromiseGuard as (api: unknown) => void],
  ["silent-exit-reminder", installSilentExitReminderHook as (api: unknown) => void],
  ["worker-ledger", installWorkerLedgerHooks as (api: unknown) => void],
  ["llm-capture", installLlmCaptureHooks as (api: unknown) => void],
  // startDispatcher (before_message_write) sits here: source-pinned below.
  ["passthrough", installPassthroughHook as (api: unknown) => void],
  ["session-index", installSessionIndexHooks as (api: unknown) => void],
  ["assistant-images", installAssistantImagesHook as (api: unknown) => void],
  ["prompt-builder", installPromptBuilderHook as (api: unknown) => void],
];

function record(): Registration[] {
  const registrations: Registration[] = [];
  for (const [owner, install] of INSTALLERS) {
    install({
      config: {},
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      runtime: { subagent: { run: vi.fn() } },
      on: (event: string) => registrations.push({ event, owner, kind: "typed" }),
      registerHook: (event: string) => registrations.push({ event, owner, kind: "legacy" }),
    });
  }
  return registrations;
}

const owners = (registrations: Registration[], event: string) =>
  registrations.filter((r) => r.event === event).map((r) => r.owner);

describe("typed hook order per event, from the plugin graph", () => {
  const registrations = record();

  it("before_prompt_build: the prompt builder alone", () => {
    expect(owners(registrations, "before_prompt_build")).toEqual(["prompt-builder"]);
  });

  it("agent:bootstrap (legacy internal hook): the bootstrap filter alone", () => {
    expect(registrations.filter((r) => r.event === "agent:bootstrap")).toEqual([
      { event: "agent:bootstrap", owner: "agent-bootstrap", kind: "legacy" },
    ]);
  });

  it("llm_output: capture, then the session index, then the image saver", () => {
    expect(owners(registrations, "llm_output")).toEqual(["llm-capture", "session-index", "assistant-images"]);
  });

  it("before_message_write: the unattended guard, [the dispatcher], the session index, then the manifest stamper", () => {
    expect(owners(registrations, "before_message_write")).toEqual([
      "unattended-promise-guard",
      "session-index",
      "assistant-images",
    ]);
  });

  it("the events the three prompt hooks do not touch keep their owners", () => {
    expect(owners(registrations, "after_tool_call")).toEqual(["unattended-promise-guard", "llm-capture"]);
    expect(owners(registrations, "llm_input")).toEqual(["llm-capture", "session-index"]);
    expect(owners(registrations, "before_model_resolve")).toEqual(["worker-ledger", "passthrough"]);
    expect(owners(registrations, "subagent_ended")).toEqual(["silent-exit-reminder", "worker-ledger"]);
    expect(owners(registrations, "session_start")).toEqual(["session-index"]);
    expect(owners(registrations, "session_end")).toEqual(["session-index"]);
    expect(owners(registrations, "subagent_spawned")).toEqual(["session-index"]);
    // The chat's compaction start is the compaction service's now
    // (runtime/src/agents/compaction-activity.ts), so no installer takes before_compaction.
    expect(owners(registrations, "before_compaction")).toEqual([]);
    expect(owners(registrations, "after_compaction")).toEqual(["session-index"]);
    expect(owners(registrations, "agent_end")).toEqual(["passthrough"]);
  });

  it("the full set of events these installers register, so a new one cannot slip in unpinned", () => {
    expect([...new Set(registrations.map((r) => r.event))].toSorted()).toEqual([
      "after_compaction",
      "after_tool_call",
      "agent:bootstrap",
      "agent_end",
      "before_message_write",
      "before_model_resolve",
      "before_prompt_build",
      "llm_input",
      "llm_output",
      "session_end",
      "session_start",
      "subagent_ended",
      "subagent_spawned",
    ]);
  });
});

describe("the dispatcher's before_message_write observer, from the source", () => {
  it("registers between the unattended guard and the session-index hooks in install.ts", () => {
    const index = readFileSync(
      join(process.cwd(), "..", "runtime", "src", "gateway", "player-one-registrations", "install.ts"),
      "utf8",
    );
    const body = index.slice(index.indexOf("installPlayerOneRegistrations"));
    const guard = body.indexOf("installUnattendedPromiseGuard(api, { hasSessionBelow })");
    const dispatcher = body.indexOf("startDispatcherV4(api)");
    const sessionIndex = body.indexOf("installSessionIndexHooks(api)");
    expect(guard).toBeGreaterThan(-1);
    expect(dispatcher).toBeGreaterThan(guard);
    expect(sessionIndex).toBeGreaterThan(dispatcher);
    const dispatcherSource = readFileSync(
      join(process.cwd(), "..", "runtime", "src", "gateway", "player-one-registrations", "runtime", "dispatcher.ts"),
      "utf8",
    );
    expect(dispatcherSource).toContain('.on?.("before_message_write"');
  });
});
