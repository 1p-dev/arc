import { describe, expect, it } from "vitest";
import { listShareSends, listShares, ShareRpcError } from "@/gateway/sharesApi";
import { readSendView, readWakeState } from "@/components/sharing/share-sends-types";
import { readShareView } from "@/components/sharing/share-types";
import { summariseChatShares } from "@/components/sharing/useChatShares";
import { fakeGateway, memberRow, SESSION, shareRow, SHARE_ID } from "./helpers/sharing-fixtures";

describe("the share wire as the page reads it", () => {
  it("a list payload with unknown fields reads as the known ones", async () => {
    const gateway = fakeGateway(() => ({ ok: true, shares: [{ ...shareRow(), surprise: { deep: true } }], extra: 1 }));
    const { shares } = await listShares(gateway, { sessionKey: SESSION });
    expect(shares).toHaveLength(1);
    expect(shares[0].shareId).toBe(SHARE_ID);
    expect(shares[0]).not.toHaveProperty("surprise");
  });

  it("an ok:false answer throws its code and the page's sentence, never the runtime's message", async () => {
    const gateway = fakeGateway(() => ({ ok: false, code: "share_not_found", message: "RUNTIME TEXT" }));
    const error = await listShares(gateway, { sessionKey: SESSION }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ShareRpcError);
    expect((error as ShareRpcError).code).toBe("share_not_found");
    expect((error as ShareRpcError).message).not.toContain("RUNTIME TEXT");
  });

  it("an error frame carries no share code and reads as invalid_request", async () => {
    const gateway = fakeGateway();
    gateway.request.mockResolvedValueOnce({ ok: false, error: { code: "INVALID_REQUEST", message: "bad params" } });
    const error = await listShares(gateway, {}).catch((e: unknown) => e);
    expect((error as ShareRpcError).code).toBe("invalid_request");
  });

  it("an unknown presence reads as unknown, so no glow is drawn", () => {
    const view = readShareView(shareRow({ members: [memberRow({ presence: "waiting" })] }));
    expect(view?.members[0].presence).toBeNull();
  });

  it("an unknown sync or send state reads as no word", () => {
    const send = readSendView({ sendId: "s1", direction: "received", state: "teleported", sync: "sideways" });
    expect(send?.state).toBeNull();
    expect(send?.sync).toBeNull();
  });

  it.each([
    ["a share without its id", () => readShareView(shareRow({ shareId: "" }))],
    ["a share of an unknown kind", () => readShareView(shareRow({ kind: "folder" }))],
    ["a share of an unknown role", () => readShareView(shareRow({ role: "admin" }))],
    ["a send without its id", () => readSendView({ direction: "sent" })],
  ])("%s is dropped", (_label, read) => {
    expect(read()).toBeNull();
  });

  it("a member or document without its key is dropped from the share", () => {
    const view = readShareView(
      shareRow({ members: [memberRow({ participantId: 7 }), memberRow()], documents: [{ state: "on" }, { filename: "a.md", state: "on", local: null }] }),
    );
    expect(view?.members).toHaveLength(1);
    expect(view?.documents.map((doc) => doc.filename)).toEqual(["a.md"]);
  });

  it("a wake card without a sender key, or with nothing waiting, is dropped", () => {
    const wake = readWakeState({
      cards: [
        { sender: { name: "x" }, messages: 1 },
        { senderKey: "k1", sender: { name: "Jake" }, messages: 0, sends: [] },
        { senderInstanceKey: "k2", sender: { name: "Sam" }, messages: 2, sends: [] },
      ],
    });
    expect(wake.cards.map((card) => card.senderKey)).toEqual(["k2"]);
  });

  it("a document is keyed by its filename and matched to a tab only by its own copy's place", () => {
    const view = readShareView(shareRow())!;
    const chat = summariseChatShares({ loaded: true, shares: [view], wake: readWakeState(null), readonlyCopies: [] }, SESSION);
    expect(chat.documentFor("ws-1", "docs/agreement.md")?.document.filename).toBe("agreement.md");
    expect(chat.documentFor("ws-1", "other/agreement.md")).toBeNull();
    expect(chat.documentFor("ws-2", "docs/agreement.md")).toBeNull();
  });

  it("the sends list reads hunks, and none survive when every hunk is malformed", async () => {
    const gateway = fakeGateway(() => ({
      ok: true,
      sends: [
        { sendId: "s1", direction: "sent", hunkList: [{ oldStart: 1, newStart: 1, oldLines: 1, newLines: 1, lines: ["-a", "+b"] }] },
        { sendId: "s2", direction: "sent", hunkList: [{ oldStart: Number.NaN, newStart: 1, lines: [] }, { oldStart: 1, newStart: -3, lines: [] }] },
      ],
      copies: [],
    }));
    const { sends } = await listShareSends(gateway, { sessionKey: SESSION, shareId: SHARE_ID, filename: "a.md" });
    expect(sends[0].hunkList?.[0].lines).toEqual(["-a", "+b"]);
    expect(sends[1].hunkList).toBeNull();
  });
});
