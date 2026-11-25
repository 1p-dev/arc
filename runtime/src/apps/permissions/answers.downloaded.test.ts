import { describe, expect, it, vi } from "vitest";

// An app that is not this installation's own (a downloaded app; none exist yet) answers no here: it must still be
// refused the operator's answers, which this installation's apps give as the operator.
vi.mock("./installation.js", () => ({ appIsThisInstallations: () => false }));

const { APP_ANSWER_METHODS, APP_METHOD_REFUSED_CODE, appMethodRefusal } = await import("./index.js");

const app = {
  source: "arc" as const,
  name: "arc-live",
  scopeProjectId: "00000000-0000-0000-0000-000000000000",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
  mintedByOwner: true as const,
};
const live = { isLive: () => true };

describe("an app that is not this installation's", () => {
  it("is refused the operator's answers and their action lease", () => {
    for (const method of APP_ANSWER_METHODS) {
      expect(appMethodRefusal(method, app, live)?.details, method).toEqual({ code: APP_METHOD_REFUSED_CODE });
    }
  });
});
