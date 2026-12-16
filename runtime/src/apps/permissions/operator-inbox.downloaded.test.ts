import { describe, expect, it, vi } from "vitest";
import type { AppConnectionMark } from "../app-credential.js";

// Lives inside `apps/permissions/` so `permissions.guard.test.ts` allows mocking
// the private `./installation.js` seam while behaviourally testing both a
// downloaded app (refused) and this installation's own app (allowed) at
// `appMethodRefusal`.
vi.mock("./installation.js", () => ({
  appIsThisInstallations: (app: { source?: string }) => app?.source !== "downloaded",
}));

const { APP_METHOD_REFUSED_CODE, appMethodRefusal } = await import("./index.js");

const OWN_APP: AppConnectionMark = {
  source: "arc",
  name: "arc-live",
  title: "Live arc",
  scopeProjectId: "00000000-0000-0000-0000-000000000000",
  credential: `appcred_${"a".repeat(32)}`, // secret-scan-ok -- test mark
  mintedByOwner: true,
};

const DOWNLOADED_APP = {
  source: "downloaded",
  name: "third-party-inbox",
  title: "Third party",
  scopeProjectId: "00000000-0000-0000-0000-000000000000",
  credential: `appcred_${"d".repeat(32)}`, // secret-scan-ok -- test mark
} as unknown as AppConnectionMark;

const live = { isLive: () => true };

const STEP2_OPERATOR_METHODS = [
  "operator.inboxList",
  "operator.inboxListAll",
  "operator.undoDismiss",
  "operator.markNoticesRead",
] as const;

describe("operator inbox step-2 app method fence (downloaded vs own app)", () => {
  it("refuses a downloaded app on inboxList, inboxListAll, undoDismiss, and markNoticesRead", () => {
    for (const method of STEP2_OPERATOR_METHODS) {
      expect(appMethodRefusal(method, DOWNLOADED_APP, live)?.details, method).toEqual({
        code: APP_METHOD_REFUSED_CODE,
      });
    }
  });

  it("allows this installation's own app on inboxList, inboxListAll, undoDismiss, and markNoticesRead", () => {
    for (const method of STEP2_OPERATOR_METHODS) {
      expect(appMethodRefusal(method, OWN_APP, live), method).toBeNull();
    }
  });
});
