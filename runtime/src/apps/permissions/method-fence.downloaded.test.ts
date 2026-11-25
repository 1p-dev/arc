import { describe, expect, it, vi } from "vitest";

// An app that is not this installation's own (a downloaded app; none exist yet) answers no here. The seam must
// still refuse it what this installation's apps reach as the operator.
vi.mock("./access.js", async (load) => ({
  ...(await load<typeof import("./access.js")>()),
  appIsThisInstallations: () => false,
}));

const { APP_METHOD_REFUSED_CODE, appMethodRefusal, appProjectScope } = await import("./index.js");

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
    for (const method of ["health", "sessions.list", "operator.respondToRequest"]) {
      expect(appMethodRefusal(method, app, live)?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
    expect(appProjectScope("health", {}, { internal: { app } }, lookup)).toMatchObject({ ok: false });
  });

  it("still reaches a project method held to its project", () => {
    expect(appMethodRefusal("chat.history", app, live)).toBeNull();
  });
});
