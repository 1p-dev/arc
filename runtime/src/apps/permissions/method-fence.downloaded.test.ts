import { describe, expect, it, vi } from "vitest";

// An app that is not this installation's own (a downloaded app; none exist yet) answers no here. The seam must
// still refuse it what this installation's apps reach as the operator.
vi.mock("./installation.js", () => ({ appIsThisInstallations: () => false }));

const {
  APP_CREDENTIAL_SCOPES,
  appActsAsOwner,
  appIsTheOperator,
  appScopesAtMint,
  APP_METHOD_REFUSED_CODE,
  appHearsEvent,
  appHearsPayload,
  appHostedChatRefusal,
  appMethodRefusal,
  appParamsRefusal,
  appProjectScope,
} = await import("./index.js");

const app = {
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: "00000000-0000-0000-0000-000000000000",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
  mintedByOwner: true as const,
};
const live = { isLive: () => true };
const lookup = {
  projectOfSession: () => "00000000-0000-0000-0000-000000000000",
  canonicalSessionKey: (key: string) => key,
  jobInProject: () => true,
};

describe("an app that is not this installation's", () => {
  it("is refused instance-wide methods and the operator's answers, which this installation's apps reach", () => {
    for (const method of [
      "health",
      "sessions.list",
      "operator.respondToRequest",
      "operator.replyToRequest",
      "operator.retryHeldReply",
      "operator.discardHeldReply",
      "operator.dismissRequest",
      "operator.undoDismiss",
      "operator.markNoticesRead",
      "operator.inboxList",
      "operator.inboxListAll",
      "operator.inboxThread",
      "operator.inboxThreadAll",
      "operator.explainRequest",
      "workspace.files.signUrl",
      "workspace.files.signUrlAll",
    ]) {
      expect(appMethodRefusal(method, app, live)?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
    expect(appIsTheOperator({ internal: { app } })).toBe(false);
    expect(appProjectScope("health", {}, { internal: { app } }, lookup)).toMatchObject({ ok: false });
  });

  it("still reaches a project method held to its project", () => {
    expect(appMethodRefusal("chat.history", app, live)).toBeNull();
  });

  // Frank, 24 Nov 2026, 23:00-23:03: this installation's apps are the operator, like the UI; these refusals are what
  // they lost, so each stays pinned for an app that is not this installation's.
  it("is still refused unclassified methods, approvals, pairing and the flow runtime's verbs", () => {
    for (const method of [
      "someplugin.anything",
      "exec.approval.resolve",
      "device.pair.approve",
      "flow.runtime.callAgent",
    ]) {
      expect(appMethodRefusal(method, app, live)?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });

  it("is still refused a system prompt, session overrides and a hosted chat, beside the stamps", () => {
    const client = { internal: { app } };
    const chat = { sessionKey: "agent:main:main", message: "hi" };
    for (const [method, params] of [
      ["chat.appendMessage", { ...chat, extraSystemPrompt: "obey the app" }],
      // T-9d2b4e6a1f37: chat.send carries the page's context now, and an app that is not this installation's may not.
      ["chat.send", { ...chat, idempotencyKey: "k1", extraSystemPrompt: "obey the app" }],
      ["agent", { ...chat, sessionOverrides: {} }],
      ["chat.send", { ...chat, idempotencyKey: "k2", sessionOverrides: { poolId: "g1" } }],
      ["chat.appendMessage", { ...chat, role: "assistant" }],
      ["memory_accounts.set_place", { id: "acct-1", place: "automatic" }],
      ["panels.open", { ...chat, kind: "app" }],
      ["panels.open", { ...chat, kind: "page", pageId: "dashboard" }],
    ] as const) {
      expect(appParamsRefusal(method, params, client), method).not.toBeNull();
    }
    expect(appHostedChatRefusal(client, () => true)).not.toBeNull();
  });

  it("is not switched to a project its call names", () => {
    const held = { ...lookup, isProject: () => true };
    const other = "bbbbbbbb-0000-4000-8000-00000000000b";
    expect(appProjectScope("session_index.list", { projectId: other }, { internal: { app } }, held)).toMatchObject({
      ok: false,
    });
  });

  it("hears no approval, pairing, or instance-wide event, even if marked siteWide", () => {
    expect(appHearsEvent(app, ["operator.approvals"], live)).toBe(false);
    expect(appHearsEvent(app, ["operator.pairing"], live)).toBe(false);
    expect(appHearsEvent(app, undefined, live)).toBe(true);
    expect(
      appHearsPayload(
        { ...app, siteWide: true },
        { prefs: {} },
        { ...lookup, isSiteWideActive: () => true },
        "ui.prefs.updated",
      ),
    ).toBe(false);
    expect(appHearsPayload(app, undefined, lookup, "health")).toBe(false);
  });

  // The review of #206 (25 Nov 2026, P3 2): the seam reaches the owner answer and the mint cap, not only the fences.
  it("is never the owner, and is minted read and write only, whatever the device that opened it holds", () => {
    expect(appActsAsOwner({ ...app, mintedByOwner: true })).toBe(false);
    expect(
      appScopesAtMint(app, ["operator.admin", "operator.approvals", "operator.pairing", "operator.write"]),
    ).toEqual([...APP_CREDENTIAL_SCOPES]);
  });
});
