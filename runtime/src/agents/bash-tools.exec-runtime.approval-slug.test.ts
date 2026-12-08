import { describe, expect, it } from "vitest";
import { EXEC_APPROVAL_MIN_PREFIX_LENGTH } from "../gateway/exec-approval-manager.js";
import { createApprovalSlug } from "./bash-tools.exec-runtime.js";

describe("the approval slug a chat card shows", () => {
  // T-1207: the gateway takes no prefix shorter than this, so a shorter slug would leave the operator's own
  // typed `/approve <slug>` unanswerable.
  it("is at least as long as the shortest id prefix the gateway takes", () => {
    const slug = createApprovalSlug("3f2a9c1e-7b44-4d0e-9a51-2c8e6b0d4f17");
    expect(slug.length).toBeGreaterThanOrEqual(EXEC_APPROVAL_MIN_PREFIX_LENGTH);
  });
});
