import { beforeEach, describe, expect, it, vi } from "vitest";

const logged = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("../logging/subsystem.js", () => ({
  createSubsystemLogger: () => ({ info: logged.info, warn: logged.warn, debug: vi.fn() }),
}));
// The real answer is every page's; the check reads only the lists, so a test hands it one.
vi.mock("./server-methods/model-purposes.js", () => ({ modelPurposesPayload: vi.fn() }));
vi.mock("../agents/routing/chat-row-routability.js", () => ({ heldChatRows: vi.fn(() => []) }));

import { checkNeedsOkAtBoot, NEEDS_OK_BOOT_CHECK_EVENT } from "./needs-ok-boot-check.js";
import type { PurposeListRow, PurposeLists } from "./server-methods/model-purpose-lists.js";
import type { ModelPurposesPayload } from "./server-methods/model-purposes.js";

const row = (key: string, extra: Partial<PurposeListRow> = {}): PurposeListRow => ({
  key,
  provider: key.split("/")[0],
  name: key,
  billing: "pay_per_use",
  decidedBy: "account",
  usable: true,
  placed: true,
  ...extra,
});
const lists = (notRoutable: PurposeListRow[]): PurposeLists => ({
  routable: [],
  notRoutable,
  off: [],
  customised: true,
});

// mai, 2026-11-16: xAI image generation was allowed while the xAI key was never allowed for images. The check writes
// nothing: the operator's switch and the key's place stay as they are, and the rule already holds the row.
describe("the startup check for rows that wait for the operator's OK", () => {
  beforeEach(() => {
    logged.info.mockClear();
    logged.warn.mockClear();
  });

  it("counts the held rows of every kind and chat, and says which, in one line", () => {
    const payload = {
      revision: 1,
      purposes: {
        imageGeneration: {
          providers: [],
          lists: lists([
            row("xai/grok-imagine-image-2.0", { switch: "always", needsOk: true, needsOkAccount: "xai:api-key" }),
            row("openai/gpt-image-1"),
          ]),
        },
      },
      liveVoice: { lists: lists([row("openai", { needsOk: true })]) },
    } as unknown as ModelPurposesPayload;
    expect(checkNeedsOkAtBoot({ payload: () => payload, chat: () => ["xai/grok-5"] })).toBe(3);
    expect(logged.info).toHaveBeenCalledWith(
      `evt=${NEEDS_OK_BOOT_CHECK_EVENT} held=3 rows=imageGeneration:xai/grok-imagine-image-2.0,live-voice:openai,chat:xai/grok-5`,
    );
  });

  it("says nothing is held on an instance where every allow has its account's yes", () => {
    const payload = { revision: 1, purposes: {} } as unknown as ModelPurposesPayload;
    expect(checkNeedsOkAtBoot({ payload: () => payload, chat: () => [] })).toBe(0);
    expect(logged.info).toHaveBeenCalledWith(`evt=${NEEDS_OK_BOOT_CHECK_EVENT} held=0`);
  });

  it("never fails the boot: a list that cannot be read is a warning", () => {
    const payload = () => {
      throw new Error("no store");
    };
    expect(checkNeedsOkAtBoot({ payload, chat: () => [] })).toBe(0);
    expect(logged.warn).toHaveBeenCalledWith(expect.stringContaining(`evt=${NEEDS_OK_BOOT_CHECK_EVENT} failed`));
  });
});
