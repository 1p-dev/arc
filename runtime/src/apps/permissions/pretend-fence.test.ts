import { describe, expect, it } from "vitest";
import type { AppConnectionMark } from "../app-credential.js";
import { APP_OUTSIDE_PROJECT_CODE, APP_ANSWER_METHODS, appProjectScope, type AppProjectLookup } from "./index.js";

/**
 * A project the config names as pretend holds the app opened in it inside it (D-1127): a check there can press every
 * button and never touch the real arc's records or the operator's Now. Each case is an app in the pretend project
 * trying to reach the real one, by naming it, by answering its questions, or by an instance-wide method.
 */

const PRETEND = "pppppppp-0000-4000-8000-00000000000a";
const REAL = "rrrrrrrr-0000-4000-8000-00000000000b";
const PRETEND_CHAT = "agent:main:aa:pretend";
const PRETEND_CHILD = "agent:main:aa:pretend-child";
const REAL_CHAT = "agent:main:aa:real";

const FILED: Record<string, string> = {
  [PRETEND_CHAT]: PRETEND,
  [PRETEND_CHILD]: PRETEND,
  [REAL_CHAT]: REAL,
};
/** The operator inbox's stored requests: the chat(s) each reaches, or none for a flow's, a job's or a notice. */
const ASKED_FROM: Record<string, string | readonly string[] | null> = {
  "req-pretend": PRETEND_CHAT,
  "req-pretend-same-reply": [PRETEND_CHAT, PRETEND_CHILD],
  "req-pretend-escape-reply": [PRETEND_CHAT, REAL_CHAT],
  "req-pretend-blank-reply": [PRETEND_CHAT, "   "],
  "req-real": REAL_CHAT,
  "req-flow": null,
};

const lookup: AppProjectLookup = {
  projectOfSession: (key) => FILED[key] ?? REAL,
  canonicalSessionKey: (key) => key.trim().toLowerCase(),
  jobInProject: () => false,
  isProject: (value) => value === PRETEND || value === REAL,
  isPretendProject: (id) => id === PRETEND,
  sessionOfRequest: (id) => ASKED_FROM[id],
};

const mark = (scopeProjectId: string): AppConnectionMark => ({
  source: "arc",
  name: "arc-live",
  scopeProjectId,
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
});
const inPretend = { internal: { app: mark(PRETEND) } };
const inReal = { internal: { app: mark(REAL) } };

const scope = (
  method: string,
  params: Record<string, unknown>,
  client: typeof inPretend = inPretend,
  using: AppProjectLookup = lookup,
) => appProjectScope(method, params, client, using, { project: client.internal.app.scopeProjectId });

function expectRefused(
  method: string,
  params: Record<string, unknown>,
  client: typeof inPretend = inPretend,
  using: AppProjectLookup = lookup,
): string {
  const answer = scope(method, params, client, using);
  expect(answer.ok, `${method} ${JSON.stringify(params)}`).toBe(false);
  if (answer.ok) {
    return "";
  }
  expect(answer.error.code).toBe("INVALID_REQUEST");
  expect(answer.error.details).toEqual({ code: APP_OUTSIDE_PROJECT_CODE });
  return answer.error.message;
}

describe("an app in a pretend project reaches the pretend project's own chats", () => {
  it("passes the project-scoped methods the Live arc app uses, held to the pretend project", () => {
    expect(scope("arc.tree", { sessionKey: PRETEND_CHAT })).toMatchObject({ ok: true, project: PRETEND });
    expect(scope("arc.records.list", { sessionKey: PRETEND_CHAT, kind: "task" })).toMatchObject({ ok: true });
    expect(scope("chat.send", { sessionKey: PRETEND_CHAT, message: "hi" })).toMatchObject({ ok: true });
    // A read that covers every project when it names none is pinned to the pretend project.
    expect(scope("journal.query", { limit: 5 })).toMatchObject({
      ok: true,
      project: PRETEND,
      params: { project: PRETEND },
    });
  });
});

describe("an app in a pretend project cannot reach the real project", () => {
  it("is refused the real project's chats on every project-scoped method", () => {
    expectRefused("arc.tree", { sessionKey: REAL_CHAT });
    expectRefused("arc.records.list", { sessionKey: REAL_CHAT, kind: "task" });
    expectRefused("chat.send", { sessionKey: REAL_CHAT, message: "hi" });
    expectRefused("journal.query", { project: REAL });
  });

  it("does not switch away by naming the real project, with a chat of either project", () => {
    // "The project is context, not authority" holds for an installation's app anywhere else; here it does not.
    expect(expectRefused("chat.send", { sessionKey: REAL_CHAT, projectId: REAL, message: "hi" })).toContain(
      "names no other project",
    );
    expectRefused("arc.tree", { sessionKey: REAL_CHAT, projectId: REAL });
    expectRefused("arc.records.list", { sessionKey: REAL_CHAT, projectId: REAL, kind: "decision" });
    expectRefused("journal.query", { project: REAL, limit: 5 });
    expectRefused("operator.respondToRequest", { requestId: "req-real", projectId: REAL, answer: "yes" });
  });

  it("holds a call whose project is the pretend one even when the stamp is the real one's and the call names it", () => {
    // The connection's last project does not matter: the call's own project decides.
    const answer = appProjectScope("config.patch", { projectId: PRETEND }, inReal, lookup, { project: REAL });
    expect(answer.ok).toBe(false);
  });
});

describe("the answers an app in a pretend project may give", () => {
  it("passes every answer method for a question asked from a pretend project's chat", () => {
    for (const method of APP_ANSWER_METHODS) {
      expect(scope(method, { requestId: "req-pretend", answer: "yes" }), method).toMatchObject({
        ok: true,
        project: PRETEND,
      });
    }
  });

  it("refuses every answer method for a question the real project's chat asked: the operator's Now", () => {
    for (const method of APP_ANSWER_METHODS) {
      expect(expectRefused(method, { requestId: "req-real", answer: "yes" }), method).toContain("another project");
    }
  });

  it("checks replyTo alongside the asking chat and refuses when replyTo points outside the pretend project", () => {
    for (const method of APP_ANSWER_METHODS) {
      expect(scope(method, { requestId: "req-pretend-same-reply", answer: "yes" }), method).toMatchObject({
        ok: true,
        project: PRETEND,
      });
      expect(expectRefused(method, { requestId: "req-pretend-escape-reply", answer: "yes" }), method).toContain(
        "another project",
      );
      expectRefused(method, { requestId: "req-pretend-blank-reply", answer: "yes" });
    }
  });

  it("decides from the stored question, never from a chat the app names beside it", () => {
    expectRefused("operator.respondToRequest", { requestId: "req-real", sessionKey: PRETEND_CHAT, answer: "yes" });
    expectRefused("operator.cancelRequest", { requestId: "req-real", session: PRETEND_CHAT });
    expectRefused("operator.retryHeldReply", { requestId: "req-real", sessionKey: PRETEND_CHAT });
    expectRefused("operator.discardHeldReply", { requestId: "req-real", sessionKey: PRETEND_CHAT });
  });

  it("never lets a pretend requestIds array smuggle a real requestId or token past the fence", () => {
    for (const method of APP_ANSWER_METHODS) {
      expect(
        expectRefused(method, { requestId: "req-real", requestIds: ["req-pretend"], answer: "yes" }),
        method,
      ).toContain("another project");
    }
    expectRefused("operator.respondToRequest", {
      token: "real-request-token", // secret-scan-ok -- made-up test token
      requestIds: ["req-pretend"],
      answer: "yes",
    });
    expect(expectRefused("operator.markNoticesRead", { requestIds: ["req-pretend", "req-real"] })).toContain(
      "another project",
    );
    expect(
      expectRefused("operator.markNoticesRead", { requestIds: ["req-pretend", "req-real"], unread: true }),
    ).toContain("another project");
    expect(expectRefused("operator.markNoticesRead", { requestIds: ["req-real"], unread: true })).toContain(
      "another project",
    );
    expect(scope("operator.markNoticesRead", { requestIds: ["req-pretend"] })).toMatchObject({
      ok: true,
      project: PRETEND,
    });
    expect(scope("operator.markNoticesRead", { requestIds: ["req-pretend"], unread: true })).toMatchObject({
      ok: true,
      project: PRETEND,
    });
  });

  it("refuses a question that cannot be placed: none, unknown, a flow's, or named in a form that is no id", () => {
    for (const requestId of ["req-flow", "req-nobody", "", "   "]) {
      expectRefused("operator.respondToRequest", { requestId, answer: "yes" });
    }
    expectRefused("operator.respondToRequest", { answer: "yes" });
    expectRefused("operator.respondToRequest", { requestId: ["req-pretend"], answer: "yes" });
    expectRefused("operator.respondToRequest", { requestId: { id: "req-pretend" }, answer: "yes" });
    expectRefused("operator.explainRequest", { requestId: 7 });
  });

  it("fails closed when the stored question cannot be read", () => {
    expectRefused("operator.respondToRequest", { requestId: "req-pretend", answer: "yes" }, inPretend, {
      ...lookup,
      sessionOfRequest: () => {
        throw new Error("the operator store is unavailable");
      },
    });
    expectRefused("operator.respondToRequest", { requestId: "req-pretend", answer: "yes" }, inPretend, {
      ...lookup,
      sessionOfRequest: undefined,
    });
  });
});

describe("every other method is refused in a pretend project", () => {
  it("refuses the instance-wide methods an installation's own app reaches anywhere else", () => {
    for (const method of [
      "config.patch",
      "config.set",
      "exec.approval.resolve",
      "journal.append",
      "arc.move",
      "arc.approve",
      "sessions.list",
      "status",
      "agents.list",
      "operator.setConfig",
      "operator.ask",
      "secrets.list",
      "cron.add",
      "no.such.method",
    ]) {
      expect(expectRefused(method, {}), method).toContain("not one an app in a pretend project may call");
    }
  });
});

describe("a project that is not pretend is held as before", () => {
  it("lets an app there answer any question and reach an instance-wide method, as the operator's page may", () => {
    expect(scope("operator.respondToRequest", { requestId: "req-real", answer: "yes" }, inReal)).toMatchObject({
      ok: true,
    });
    expect(scope("operator.respondToRequest", { requestId: "req-flow", answer: "yes" }, inReal)).toMatchObject({
      ok: true,
    });
    expect(scope("sessions.list", {}, inReal)).toMatchObject({ ok: true });
  });

  it("is judged as before when the lookup has no pretend projects", () => {
    const stand = { ...lookup, isPretendProject: undefined, sessionOfRequest: undefined };
    expect(scope("config.patch", {}, inPretend, stand)).toMatchObject({ ok: true });
  });
});

describe("the pretend list itself", () => {
  it("fails closed when the config cannot be read", () => {
    const broken: AppProjectLookup = {
      ...lookup,
      isPretendProject: () => {
        throw new Error("the config is unreadable");
      },
    };
    expectRefused("chat.send", { sessionKey: PRETEND_CHAT }, inPretend, broken);
    expectRefused("sessions.list", {}, inReal, broken);
  });
});

describe("a pretend project's app set to whole site after its one-time warning", () => {
  const siteWidePretendArc = {
    internal: {
      app: {
        ...mark(PRETEND),
        siteWide: true as const,
        siteWidePageId: "ops",
        siteWideItemId: "live",
      },
    },
  };
  const siteWidePretendProjectApp = {
    internal: {
      app: {
        source: "project" as const,
        projectId: PRETEND,
        name: "test-dashboard",
        scopeProjectId: PRETEND,
        credential: `appcred_${"b".repeat(32)}`, // secret-scan-ok -- a test mark, not a value
        siteWide: true as const,
        siteWidePageId: "ops",
        siteWideItemId: "test-dash",
      },
    },
  };

  const activeLookup: AppProjectLookup = { ...lookup, isSiteWideActive: (app) => app.siteWide === true };

  it("is not held by pretend-fence once its mark is actively site-wide, for both Arc and project apps", () => {
    for (const client of [siteWidePretendArc, siteWidePretendProjectApp]) {
      expect(scope("chat.send", { sessionKey: REAL_CHAT, message: "hi" }, client, activeLookup)).toEqual({
        ok: true,
        project: PRETEND,
        siteWide: true,
      });
      expect(scope("journal.query", { project: REAL }, client, activeLookup)).toEqual({
        ok: true,
        project: REAL,
        siteWide: true,
      });
      expect(scope("sessions.list", {}, client, activeLookup)).toEqual({
        ok: true,
        project: PRETEND,
        siteWide: true,
      });
      expect(
        scope("operator.respondToRequest", { requestId: "req-real", answer: "yes" }, client, activeLookup),
      ).toEqual({
        ok: true,
        project: PRETEND,
        siteWide: true,
      });
    }
  });

  it("still holds every other app in the same pretend project and re-holds the app immediately if site-wide is revoked", () => {
    // Another app in the same pretend project without siteWide stays held.
    expectRefused("chat.send", { sessionKey: REAL_CHAT, message: "hi" }, inPretend);
    expectRefused("operator.respondToRequest", { requestId: "req-real", answer: "yes" }, inPretend);
    expectRefused("sessions.list", {}, inPretend);

    // If live site-wide status turns off on the same connection, pretend-fence holds it again immediately.
    const revokedLookup: AppProjectLookup = { ...lookup, isSiteWideActive: () => false };
    expectRefused("chat.send", { sessionKey: REAL_CHAT, message: "hi" }, siteWidePretendArc, revokedLookup);
    expectRefused(
      "operator.respondToRequest",
      { requestId: "req-real", answer: "yes" },
      siteWidePretendArc,
      revokedLookup,
    );
    expectRefused("sessions.list", {}, siteWidePretendArc, revokedLookup);
  });
});
