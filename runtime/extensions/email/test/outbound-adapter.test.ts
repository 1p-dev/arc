import { describe, it, expect, beforeEach, vi } from "vitest";

// Mock the runtime singleton the adapter reaches for. vi.hoisted keeps the
// shared recorders available inside the (hoisted) vi.mock factories.
const h = vi.hoisted(() => {
  const sent: Array<{ accountId: string; input: any }> = [];
  const mediaCalls: Array<{ mediaUrl: string; options: any }> = [];
  const state = {
    mediaResult: {
      buffer: Buffer.from("PDFDATA"),
      contentType: "application/pdf",
      fileName: "report.pdf",
    } as { buffer: Buffer; contentType?: string; fileName?: string },
  };
  return {
    sent,
    mediaCalls,
    state,
    runtime: {
      send: async (accountId: string, input: any) => {
        sent.push({ accountId, input });
        return { messageId: "<abc@example.com>", smtp: {} };
      },
      startAccount: async () => {},
      sessionKeyForOutbound: (_accountId: string, addr: string) => `agent:main:email:dm:${addr}`,
      listAccountIds: () => ["default"],
      defaultAccountId: () => "preferred",
    },
  };
});

vi.mock("../src/channel.js", () => ({
  getEmailChannelRuntime: () => h.runtime,
}));

// Stub the shared media loader so the test never touches the filesystem/network.
// We assert mediaLocalRoots are forwarded so the real loader's root enforcement
// is actually wired through.
vi.mock("player-one/plugin-sdk/web-media", () => ({
  loadWebMedia: async (mediaUrl: string, _maxBytes: number, options: any) => {
    h.mediaCalls.push({ mediaUrl, options });
    return h.state.mediaResult;
  },
}));

const { emailOutbound } = await import("../src/outbound-adapter.js");

function send(ctx: Record<string, unknown>): Promise<any> {
  // sendText is attached by createAttachedChannelResultAdapter.
  return (emailOutbound as unknown as { sendText: (c: any) => Promise<any> }).sendText({
    accountId: "default",
    ...ctx,
  });
}

function sendMedia(ctx: Record<string, unknown>): Promise<any> {
  return (emailOutbound as unknown as { sendMedia: (c: any) => Promise<any> }).sendMedia({
    accountId: "default",
    ...ctx,
  });
}

describe("emailOutbound.sendText optional fields", () => {
  beforeEach(() => {
    h.sent.length = 0;
  });

  it("mails an unverified conversation's address, threaded and recorded under that conversation", async () => {
    await send({ to: "unverified:owner@example.com", text: "Did you send this?", subject: "A message in your name" });
    const { input } = h.sent[0]!;
    expect(input.to).toEqual([{ address: "owner@example.com" }]);
    expect(input.sessionKey).toBe("agent:main:email:dm:unverified:owner@example.com");
    // The verified address keeps its own thread.
    await send({ to: "owner@example.com", text: "Hi" });
    expect(h.sent[1]!.input.sessionKey).toBe("agent:main:email:dm:owner@example.com");
  });

  it("maps subject + cc + bcc through to the SMTP send input", async () => {
    const res = await send({
      to: "a@example.com",
      text: "Hi there\nbody line",
      subject: "Quarterly numbers",
      cc: "c@example.com, C Two <c2@example.com>",
      bcc: "b@example.com",
    });
    expect(res.messageId).toBe("<abc@example.com>");
    const { input } = h.sent[0]!;
    expect(input.to).toEqual([{ address: "a@example.com" }]);
    expect(input.subject).toBe("Quarterly numbers");
    expect(input.cc).toEqual([{ address: "c@example.com" }, { address: "c2@example.com", name: "C Two" }]);
    expect(input.bcc).toEqual([{ address: "b@example.com" }]);
    expect(input.body).toBe("Hi there\nbody line");
    expect(input.sessionKey).toBe("agent:main:email:dm:a@example.com");
  });

  it("uses the configured default account when accountId is omitted", async () => {
    await (emailOutbound as unknown as { sendText: (c: any) => Promise<any> }).sendText({
      to: "a@example.com",
      text: "Body",
    });
    expect(h.sent[0]!.accountId).toBe("preferred");
  });

  it("omits cc/bcc when not supplied", async () => {
    await send({ to: "a@example.com", text: "Body", subject: "S" });
    expect(h.sent[0]!.input.cc).toBeUndefined();
    expect(h.sent[0]!.input.bcc).toBeUndefined();
  });

  it("derives a subject from the first body line when none given", async () => {
    await send({ to: "a@example.com", text: "First line here\nrest of the body" });
    expect(h.sent[0]!.input.subject).toBe("First line here");
  });

  it("falls back to (no subject) for an empty body", async () => {
    await send({ to: "a@example.com", text: "   \n  " });
    expect(h.sent[0]!.input.subject).toBe("(no subject)");
  });

  it("throws when `to` resolves to no recipients", async () => {
    await expect(send({ to: " , ; ", text: "x" })).rejects.toThrow(/no recipients/);
  });
});

describe("emailOutbound.sendMedia attachments", () => {
  beforeEach(() => {
    h.sent.length = 0;
    h.mediaCalls.length = 0;
    h.state.mediaResult = {
      buffer: Buffer.from("PDFDATA"),
      contentType: "application/pdf",
      fileName: "report.pdf",
    };
  });

  it("loads the media and sends it as an attachment alongside subject/cc/bcc", async () => {
    const res = await sendMedia({
      to: "a@example.com",
      text: "Here is the report",
      subject: "Q2 report",
      cc: "c@example.com",
      mediaUrl: "/home/node/.1p/workspaces/main/report.pdf",
      mediaLocalRoots: ["/home/node/.1p/workspaces/main"],
    });
    expect(res.messageId).toBe("<abc@example.com>");
    // localRoots are forwarded so the loader enforces the agent's scoped roots.
    expect(h.mediaCalls[0]!.mediaUrl).toBe("/home/node/.1p/workspaces/main/report.pdf");
    expect(h.mediaCalls[0]!.options.localRoots).toEqual(["/home/node/.1p/workspaces/main"]);
    const { input } = h.sent[0]!;
    expect(input.subject).toBe("Q2 report");
    expect(input.cc).toEqual([{ address: "c@example.com" }]);
    expect(input.body).toBe("Here is the report");
    expect(input.attachments).toEqual([
      { filename: "report.pdf", contentType: "application/pdf", content: Buffer.from("PDFDATA") },
    ]);
  });

  it("derives a filename from the URL and defaults the content type when the loader gives none", async () => {
    h.state.mediaResult = { buffer: Buffer.from("X"), contentType: undefined, fileName: undefined };
    await sendMedia({
      to: "a@example.com",
      text: "doc",
      mediaUrl: "https://files.example.com/path/invoice-2026.pdf?token=abc",
    });
    const att = h.sent[0]!.input.attachments[0];
    expect(att.filename).toBe("invoice-2026.pdf");
    expect(att.contentType).toBe("application/octet-stream");
    expect(att.content).toEqual(Buffer.from("X"));
  });

  it("derives the subject from the caption when none is supplied", async () => {
    await sendMedia({
      to: "a@example.com",
      text: "Monthly figures attached\nsee inside",
      mediaUrl: "/root/report.pdf",
      mediaLocalRoots: ["/root"],
    });
    expect(h.sent[0]!.input.subject).toBe("Monthly figures attached");
  });
});

describe("emailOutbound embeds the workspace pictures its body names", () => {
  beforeEach(() => {
    h.sent.length = 0;
    h.mediaCalls.length = 0;
    h.state.mediaResult = { buffer: Buffer.from("JPEGDATA"), contentType: "image/jpeg", fileName: "windmill.jpg" };
  });

  it("sends the picture inline by its Content-ID where the body names it, read under the roots, and not again as an attachment", async () => {
    // Live on mai: the body's picture pointed at a workspace path the recipient could not reach, so it arrived broken
    // in the text and whole only as an attachment at the bottom.
    const roots = ["/home/node/.1p/workspaces/projects/p1"];
    const picture = "/home/node/.1p/workspaces/projects/p1/media/generated/windmill.jpg";
    await sendMedia({
      to: "a@example.com",
      text: `Hello,\n\n![The windmill](${picture})\n\nBest,\nFrank`,
      mediaUrl: picture,
      mediaLocalRoots: roots,
    });
    expect(h.mediaCalls.every((call) => call.options.localRoots === roots)).toBe(true);
    const { input } = h.sent[0]!;
    expect(input.body).toBe("Hello,\n\n![The windmill](cid:picture-1@player-one)\n\nBest,\nFrank");
    expect(input.attachments).toEqual([
      {
        filename: "windmill.jpg",
        contentType: "image/jpeg",
        content: Buffer.from("JPEGDATA"),
        cid: "picture-1@player-one",
      },
    ]);
  });

  it("leaves a picture on the web as written", async () => {
    await send({ to: "a@example.com", text: "![logo](https://example.com/logo.png)" });
    expect(h.mediaCalls).toEqual([]);
    expect(h.sent[0]!.input.body).toBe("![logo](https://example.com/logo.png)");
  });
});
