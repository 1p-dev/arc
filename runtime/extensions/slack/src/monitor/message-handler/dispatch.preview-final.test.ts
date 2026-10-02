import { describe, expect, it, vi } from "vitest";
import { createSlackDraftStream } from "../../draft-stream.js";
import { deliverSlackReplyOverPreview } from "./dispatch.js";

type DraftStreamParams = Parameters<typeof createSlackDraftStream>[0];
type DraftSendFn = NonNullable<DraftStreamParams["send"]>;
type DraftRemoveFn = NonNullable<DraftStreamParams["remove"]>;

// One Slack reply is one message. The preview of a reply is posted at its
// first partial and becomes the reply when the final text is edited into it;
// every other path that posts the reply must leave no preview beside it. On
// mai (2026-10-02) a short reply ended while its preview's first post was
// still on its way, posted itself, and the preview landed after it: every
// such reply arrived twice, once as the agent and once as the app.

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function harness(options: { send?: DraftSendFn } = {}) {
  const send = options.send ?? vi.fn<DraftSendFn>(async () => ({ channelId: "C1", messageId: "111.222" }));
  const remove = vi.fn<DraftRemoveFn>(async () => {});
  const draft = createSlackDraftStream({
    target: "user:U1",
    token: "xoxb-test",
    throttleMs: 250,
    send,
    edit: vi.fn(async () => {}),
    remove,
  });
  const editPreview = vi.fn(async (_channelId: string, _messageId: string, _text: string) => {});
  const deliverNormally = vi.fn(async () => {});
  const markStatusComplete = vi.fn(async () => {});
  return { draft, send, remove, editPreview, deliverNormally, markStatusComplete };
}

describe("a Slack reply delivered over its preview", () => {
  it("is edited into a preview whose first post was still on its way, not posted beside it", async () => {
    const posted = deferred<{ channelId: string; messageId: string }>();
    const h = harness({ send: vi.fn<DraftSendFn>(() => posted.promise) });

    h.draft.update("Done.");
    const delivering = deliverSlackReplyOverPreview({
      payload: { text: "Done." },
      draft: h.draft,
      previewStreamingEnabled: true,
      streamMode: "replace",
      hasStreamedMessage: true,
      editPreview: h.editPreview,
      markStatusComplete: h.markStatusComplete,
      deliverNormally: h.deliverNormally,
    });
    posted.resolve({ channelId: "C1", messageId: "111.222" });
    await delivering;

    // Messages on Slack: the preview's one post, and nothing else.
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.deliverNormally).not.toHaveBeenCalled();
    expect(h.editPreview).toHaveBeenCalledWith("C1", "111.222", "Done.", undefined);
  });

  it("removes the preview when the reply cannot be edited into it", async () => {
    const h = harness();
    h.draft.update("Working on it");
    await h.draft.flush();
    h.editPreview.mockRejectedValueOnce(new Error("cant_update_message"));

    const result = await deliverSlackReplyOverPreview({
      payload: { text: "Here is the answer." },
      draft: h.draft,
      previewStreamingEnabled: true,
      streamMode: "replace",
      hasStreamedMessage: true,
      editPreview: h.editPreview,
      markStatusComplete: h.markStatusComplete,
      deliverNormally: h.deliverNormally,
    });

    expect(h.remove).toHaveBeenCalledWith("C1", "111.222", expect.anything());
    expect(h.deliverNormally).toHaveBeenCalledTimes(1);
    expect(result.previewRemoved).toBe(true);
  });

  it("posts a reply with no preview exactly once", async () => {
    const h = harness();
    await deliverSlackReplyOverPreview({
      payload: { text: "Hello." },
      draft: h.draft,
      previewStreamingEnabled: true,
      streamMode: "replace",
      hasStreamedMessage: false,
      editPreview: h.editPreview,
      markStatusComplete: h.markStatusComplete,
      deliverNormally: h.deliverNormally,
    });
    expect(h.send).not.toHaveBeenCalled();
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.deliverNormally).toHaveBeenCalledTimes(1);
  });
});

describe("the Slack reply preview", () => {
  it("is posted under the agent's name, which an edit cannot change later", async () => {
    const send = vi.fn<DraftSendFn>(async () => ({ channelId: "C1", messageId: "111.222" }));
    const draft = createSlackDraftStream({
      target: "user:U1",
      token: "xoxb-test",
      throttleMs: 250,
      identity: { username: "Mai", iconEmoji: ":robot_face:" },
      send,
    });
    draft.update("Hi");
    await draft.flush();
    expect(send).toHaveBeenCalledWith(
      "user:U1",
      "Hi",
      expect.objectContaining({ identity: { username: "Mai", iconEmoji: ":robot_face:" } }),
    );
  });
});
