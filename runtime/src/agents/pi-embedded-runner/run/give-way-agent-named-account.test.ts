import { describe, expect, it } from "vitest";
import type { SessionEntry } from "../../../config/sessions/types.js";
import type { AuthProfileStore } from "../../auth-profiles/types.js";
import { giveWayAgentNamedAccount } from "./give-way-agent-named-account.js";

const KEPT = "anthropic:kept";
const ON = "anthropic:on";
const signIn = { type: "oauth", provider: "anthropic", access: "a", refresh: "r", expires: 4_102_444_800_000 }; // secret-scan-ok: inert fixture
const store = (kept: boolean) => () =>
  ({
    version: 1,
    profiles: { [KEPT]: signIn, [ON]: signIn },
    accountPlace: { [KEPT]: kept ? "not_routable" : "routable", [ON]: "routable" },
  }) as unknown as AuthProfileStore;
const row = (over: Partial<SessionEntry> = {}): SessionEntry => ({
  sessionId: "s",
  updatedAt: 1,
  providerOverride: "anthropic",
  modelOverride: "claude-opus-5-5",
  authProfileOverride: KEPT,
  authProfileOverrideSource: "user",
  modelInitiatedBy: "agent",
  ...over,
});
const run = () => ({
  authProfileId: KEPT as string | undefined,
  authProfileIdSource: "user" as "auto" | "user" | undefined,
  pickedAccountId: KEPT as string | undefined,
  allowedProfileIds: [KEPT, ON] as readonly string[] | undefined,
});

describe("a run that waited, on an account an agent named", () => {
  it.each([
    ["beside the model", row()],
    ["in the model", row({ modelOverride: `claude-opus-5-5@${KEPT}`, authProfileOverride: undefined })],
  ])("leaves it, named %s, once only a person may pick it", (_where, entry) => {
    const waited = run();
    giveWayAgentNamedAccount(waited, entry, store(true), {});
    expect(waited).toEqual({
      authProfileId: undefined,
      authProfileIdSource: undefined,
      pickedAccountId: undefined,
      allowedProfileIds: [ON],
    });
  });

  it.each([
    ["loses the chat's fast mode with the account", true, undefined],
    ["keeps the chat's fast mode with the account", false, true],
  ])("%s", (_what, kept, expected) => {
    const waited: Parameters<typeof giveWayAgentNamedAccount>[0] = { ...run(), chatFastMode: true };
    giveWayAgentNamedAccount(waited, row(), store(kept), {});
    expect(waited.chatFastMode).toBe(expected);
  });

  it("chooses as a chat with no account when its list held that one alone", () => {
    const waited = { ...run(), allowedProfileIds: [KEPT] as readonly string[] | undefined };
    giveWayAgentNamedAccount(waited, row(), store(true), {});
    expect(waited.allowedProfileIds).toBeUndefined();
  });

  it.each([
    ["the account is still on for chat", row(), false, {}],
    ["a person picked it", row({ modelInitiatedBy: undefined }), true, {}],
    ["the run has a model of its own", row(), true, { keepSessionAccount: true as const }],
  ])("keeps it when %s", (_why, entry, kept, own) => {
    const waited = { ...run(), ...own };
    giveWayAgentNamedAccount(waited, entry, store(kept), {});
    expect(waited).toEqual({ ...run(), ...own });
  });
});
