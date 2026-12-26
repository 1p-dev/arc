import "../../auto-reply/reply.directive.directive-behavior.e2e-mocks.js";
import { describe, expect, it, vi } from "vitest";
import { fixtureModel } from "../../../test/helpers/models.js";
import type { QueuedSessionInput } from "../../agents/session-input/types.js";
import {
  installDirectiveBehaviorE2EHooks,
  makeWhatsAppDirectiveConfig,
  sessionStorePath,
  TEST_MODEL_REF,
  withTempHome,
} from "../../auto-reply/reply.directive.directive-behavior.e2e-harness.js";
import { createAcpSessionMeta } from "../../auto-reply/reply/test-fixtures/acp-runtime.js";
import type { PlayerOneConfig } from "../../config/config.js";
import { SessionStore } from "../../config/sessions.js";
import type { InputProvenance } from "../../sessions/input-provenance.js";

// A `/model <provider/model>@<account>` that waited in the composer's queue, run by the queue's own runner.

const state = vi.hoisted(() => ({
  cfg: {} as PlayerOneConfig,
  models: undefined as unknown,
  appendAssistant: vi.fn(),
}));

vi.mock("../../config/config.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../config/config.js")>()),
  loadConfig: () => state.cfg,
}));
vi.mock("../../agents/harness-chat-model/chat-models.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../agents/harness-chat-model/chat-models.js")>()),
  harnessChatModels: async () => state.models,
}));
vi.mock("../harness-pool/named-account-check.js", () => ({ namedAccountRefusal: () => undefined }));
vi.mock("./chat-transcript-append.js", () => ({
  appendUserTranscriptMessage: vi.fn(),
  appendAssistantTranscriptMessage: state.appendAssistant,
}));

const { createComposerCommandRunner } = await import("./chat-queue-executors.js");

const CHAT = "agent:main:harness-queued-account";
const MODEL = fixtureModel("named-small");

async function runQueuedPick(home: string, steerProvenance: InputProvenance | undefined) {
  const storePath = sessionStorePath(home);
  await SessionStore.upsert(storePath, CHAT, {
    sessionId: "harness-queued-account-1",
    updatedAt: Date.now(),
    acp: createAcpSessionMeta({ agent: "claude" }),
  });
  state.models = { agentId: "main", harness: "claude", models: [MODEL.ref], source: "arc", agentDefault: MODEL.ref };
  state.cfg = makeWhatsAppDirectiveConfig(
    home,
    { model: TEST_MODEL_REF, models: { [TEST_MODEL_REF]: { alias: "primary" } } },
    { acp: { enabled: true, dispatch: { enabled: true } }, session: { store: storePath } },
  ) as unknown as PlayerOneConfig;
  state.appendAssistant.mockReset();
  const item = {
    deliveryId: "delivery-1",
    sessionKey: CHAT,
    idempotencyKey: "queued-pick-1",
    createdAt: Date.now(),
    composerItem: true,
    payload: {
      input: { kind: "user", text: `/model ${MODEL.ref}@anthropic:work`, isSlashCommand: true },
      ...(steerProvenance ? { steerProvenance } : {}),
    },
  } as unknown as QueuedSessionInput;
  await createComposerCommandRunner({ loadGatewayModelCatalog: async () => [] })(
    item,
    new AbortController().signal,
    vi.fn(),
  );
  return {
    reply: state.appendAssistant.mock.calls.map((call) => String(call[0]?.message ?? "")).join("\n"),
    row: SessionStore.get(storePath, CHAT),
  };
}

describe("a queued /model with an account in a Claude Code chat", () => {
  installDirectiveBehaviorE2EHooks();

  it("sets the account when the operator queued it", async () => {
    await withTempHome(async (home) => {
      const { reply, row } = await runQueuedPick(home, {
        kind: "external_user",
        sourceChannel: "webchat",
        origin: "operator",
      });
      expect(reply).toContain(`Model set to ${MODEL.ref} with account anthropic:work`);
      expect(row).toMatchObject({ authProfileOverride: "anthropic:work", authProfileOverrideSource: "user" });
    });
  });

  it.each([
    ["with no stamp of who queued it", undefined],
    ["stamped as someone else's", { kind: "external_user", sourceChannel: "webchat", origin: "direct" }],
  ] as Array<[string, InputProvenance | undefined]>)("sets nothing for a row %s", async (_label, steerProvenance) => {
    await withTempHome(async (home) => {
      const { row } = await runQueuedPick(home, steerProvenance);
      expect(row?.authProfileOverride).toBeUndefined();
      expect(row?.modelOverride).toBeUndefined();
    });
  });
});
