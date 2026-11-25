/**
 * An app that is not this installation's own does not act as the owner (`apps/permissions/access.ts`,
 * `appActsAsOwner`), so its call is `api`, even when the operator's device opened it. None exists yet: a downloaded
 * app will answer no there (Frank, 24 Nov 2026, 23:02). The review of #270 (A-1125-15) asked for this case, so the
 * owner check's answer is stood in for as such an app's would be, and the voice door must follow it. It lives here,
 * not beside the voice door, because only this module may stand in for its own parts (`permissions.guard.test.ts`).
 * It pins that the voice door follows `appActsAsOwner`, not that a non-installation app answers no there:
 * `appActsAsOwner` calls `appIsThisInstallations` inside `access.ts`, where no mock reaches, so nothing pins that link
 * until a real install record exists (review of #273).
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("./access.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./access.js")>()),
  // A downloaded app: not this installation's, so never the owner, whoever opened it.
  appActsAsOwner: () => false,
}));

const { voiceCallStarterOrigin } = await import("../../voice/call-starter-origin.js");

/** An app connection's mark, with a made-up credential: nothing here checks it. */
const APP_MARK = {
  source: "arc",
  name: "downloaded",
  scopeProjectId: "proj_test",
  credential: "appcred_test", // secret-scan-ok -- a test mark, not a value
} as const;

describe("a call an app that is not this installation's starts", () => {
  it("is api, though the operator's device opened it", () => {
    const client = {
      connect: { scopes: ["operator.read", "operator.write"] },
      internal: { app: { ...APP_MARK, mintedByOwner: true as const } },
    };
    expect(voiceCallStarterOrigin(client)).toBe("api");
  });
});
