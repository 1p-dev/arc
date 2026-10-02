import { describe, expect, it } from "vitest";
import { msteamsPlugin } from "./channel.js";
import { resolveMSTeamsAutoThreadId } from "./threading.js";

describe("msteams message tool threading", () => {
  const toolContext = {
    currentChannelId: "conversation:19:room@thread.tacv2",
    currentThreadTs: "1700000000001",
  };

  it("sends into the current thread when the target is the conversation the turn came from", () => {
    expect(resolveMSTeamsAutoThreadId({ to: "conversation:19:room@thread.tacv2", toolContext })).toBe("1700000000001");
    expect(resolveMSTeamsAutoThreadId({ to: "19:ROOM@thread.tacv2", toolContext })).toBe("1700000000001");
  });

  it("starts a new message anywhere else", () => {
    expect(resolveMSTeamsAutoThreadId({ to: "conversation:19:other@thread.tacv2", toolContext })).toBeUndefined();
    expect(resolveMSTeamsAutoThreadId({ to: "user:aad-1", toolContext })).toBeUndefined();
    expect(
      resolveMSTeamsAutoThreadId({ to: "conversation:19:room@thread.tacv2", toolContext: { currentChannelId: "x" } }),
    ).toBeUndefined();
  });

  it("names the thread root for a reply in a thread, and the post itself for a top-level channel post", () => {
    const build = msteamsPlugin.threading?.buildToolContext;
    expect(build).toBeDefined();
    const base = { Channel: "msteams", To: "conversation:19:room@thread.tacv2", CurrentMessageId: "1700000000099" };
    expect(
      build?.({ cfg: {} as never, context: { ...base, ChatType: "channel", ReplyToId: "1700000000001" } })
        ?.currentThreadTs,
    ).toBe("1700000000001");
    expect(build?.({ cfg: {} as never, context: { ...base, ChatType: "channel" } })?.currentThreadTs).toBe(
      "1700000000099",
    );
    // A chat has no threads.
    expect(build?.({ cfg: {} as never, context: { ...base, ChatType: "group" } })?.currentThreadTs).toBeUndefined();
  });
});
