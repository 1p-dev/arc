import type { WebClient } from "@slack/web-api";
import { describe, expect, it, vi } from "vitest";
import { createSlackSendTestClient, installSlackBlockTestMocks } from "./blocks.test-helpers.js";

installSlackBlockTestMocks();

vi.mock("../../../src/infra/net/fetch-guard.js", () => ({
  fetchWithSsrFGuard: async (params: { url: string }) => ({
    response: new Response("ok", { status: 200 }),
    finalUrl: params.url,
    release: async () => {},
  }),
  withTrustedEnvProxyGuardedFetchMode: (params: Record<string, unknown>) => ({
    ...params,
    mode: "trusted_env_proxy",
  }),
}));

vi.mock("player-one/plugin-sdk/web-media", () => ({
  loadWebMedia: vi.fn(async () => ({
    buffer: Buffer.from("fake-image"),
    contentType: "image/png",
    kind: "image",
    fileName: "chart.png",
  })),
}));

const { sendMessageSlack } = await import("./send.js");
const { sendSlackMessage } = await import("./actions.js");

type UnfurlOpts = { unfurlLinks?: boolean; unfurlMedia?: boolean };
type Payload = Record<string, unknown>;

const LINK_TEXT = "Chat: <https://example.com/chat/1|Open the chat>";
// Past SLACK_TEXT_LIMIT (8000), so the text splits into several posts.
const LONG_TEXT = `${LINK_TEXT} ${"a".repeat(8500)}`;
const MISSING_CUSTOMIZE_SCOPE = Object.assign(new Error("An API error occurred: missing_scope"), {
  data: { error: "missing_scope", needed: "chat:write.customize" },
});

function postedPayloads(client: { chat: { postMessage: ReturnType<typeof vi.fn> } }): Payload[] {
  return client.chat.postMessage.mock.calls.map((call) => call[0] as Payload);
}

function createMediaTestClient() {
  const client = {
    conversations: { open: vi.fn(async () => ({ channel: { id: "D123" } })) },
    chat: { postMessage: vi.fn(async () => ({ ts: "171234.567" })) },
    files: {
      getUploadURLExternal: vi.fn(async () => ({
        ok: true,
        upload_url: "https://uploads.slack.test/upload",
        file_id: "F001",
      })),
      completeUploadExternal: vi.fn(async () => ({ ok: true })),
    },
  };
  return client as typeof client & WebClient;
}

// `atLeast` is how many posts the path must have made; a long text may split into more.
type PathRun = { payloads: Payload[]; atLeast: number };

// Every way sendMessageSlack reaches chat.postMessage.
const paths: Record<string, (unfurl: UnfurlOpts) => Promise<PathRun>> = {
  "a single text post": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LINK_TEXT, { token: "xoxb-test", client, ...unfurl });
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
  "a Block Kit post": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LINK_TEXT, {
      token: "xoxb-test",
      client,
      blocks: [{ type: "section", text: { type: "mrkdwn", text: LINK_TEXT } }],
      ...unfurl,
    });
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
  "every chunk of a long text": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LONG_TEXT, { token: "xoxb-test", client, ...unfurl });
    return { payloads: postedPayloads(client), atLeast: 2 };
  },
  "the text that follows an uploaded file": async (unfurl) => {
    const client = createMediaTestClient();
    await sendMessageSlack("channel:C123", LONG_TEXT, {
      token: "xoxb-test",
      client,
      mediaUrl: "/tmp/chart.png",
      ...unfurl,
    });
    // The first chunk is the upload's caption, which carries no unfurl flags.
    expect(client.files.completeUploadExternal).toHaveBeenCalledTimes(1);
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
  "a post as an agent identity": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LINK_TEXT, {
      token: "xoxb-test",
      client,
      identity: { username: "Mai", iconEmoji: ":robot_face:" },
      ...unfurl,
    });
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
  "a post as an agent icon URL": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LINK_TEXT, {
      token: "xoxb-test",
      client,
      identity: { iconUrl: "https://example.com/mai.png" },
      ...unfurl,
    });
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
  "the retry without the agent's name": async (unfurl) => {
    const client = createSlackSendTestClient();
    client.chat.postMessage.mockRejectedValueOnce(MISSING_CUSTOMIZE_SCOPE);
    await sendMessageSlack("channel:C123", LINK_TEXT, {
      token: "xoxb-test",
      client,
      identity: { username: "Mai" },
      ...unfurl,
    });
    const payloads = postedPayloads(client);
    expect(payloads[1]).not.toHaveProperty("username");
    return { payloads, atLeast: 2 };
  },
  "the sendSlackMessage helper": async (unfurl) => {
    const client = createSlackSendTestClient();
    await sendSlackMessage("channel:C123", LINK_TEXT, { token: "xoxb-test", client, ...unfurl });
    return { payloads: postedPayloads(client), atLeast: 1 };
  },
};

const cases: { name: string; unfurl: UnfurlOpts; expected: Payload }[] = [
  {
    name: "both off",
    unfurl: { unfurlLinks: false, unfurlMedia: false },
    expected: { unfurl_links: false, unfurl_media: false },
  },
  {
    name: "both on",
    unfurl: { unfurlLinks: true, unfurlMedia: true },
    expected: { unfurl_links: true, unfurl_media: true },
  },
  { name: "links off only", unfurl: { unfurlLinks: false }, expected: { unfurl_links: false } },
  { name: "media off only", unfurl: { unfurlMedia: false }, expected: { unfurl_media: false } },
  {
    name: "links on, media off",
    unfurl: { unfurlLinks: true, unfurlMedia: false },
    expected: { unfurl_links: true, unfurl_media: false },
  },
];

describe("sendMessageSlack unfurl flags", () => {
  for (const [pathName, run] of Object.entries(paths)) {
    describe(pathName, () => {
      for (const { name, unfurl, expected } of cases) {
        it(`sends exactly the flags that were set: ${name}`, async () => {
          const { payloads, atLeast } = await run(unfurl);

          expect(payloads.length).toBeGreaterThanOrEqual(atLeast);
          for (const payload of payloads) {
            expect(payload.unfurl_links).toBe(expected.unfurl_links);
            expect(payload.unfurl_media).toBe(expected.unfurl_media);
            expect("unfurl_links" in payload).toBe("unfurl_links" in expected);
            expect("unfurl_media" in payload).toBe("unfurl_media" in expected);
          }
        });
      }

      it("sends neither key when both are omitted", async () => {
        const { payloads, atLeast } = await run({});

        expect(payloads.length).toBeGreaterThanOrEqual(atLeast);
        for (const payload of payloads) {
          expect(Object.keys(payload).filter((key) => key.startsWith("unfurl"))).toEqual([]);
        }
      });

      it("sends neither key when both are passed as undefined", async () => {
        const { payloads } = await run({ unfurlLinks: undefined, unfurlMedia: undefined });

        for (const payload of payloads) {
          expect(Object.keys(payload).filter((key) => key.startsWith("unfurl"))).toEqual([]);
        }
      });
    });
  }

  it("leaves a send with no unfurl options byte for byte as it was", async () => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", "Hello", { token: "xoxb-test", client });

    expect(postedPayloads(client)).toStrictEqual([{ channel: "C123", text: "Hello", thread_ts: undefined }]);
  });

  it("leaves a Block Kit send with no unfurl options byte for byte as it was", async () => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", "", {
      token: "xoxb-test",
      client,
      blocks: [{ type: "divider" }],
      threadTs: "171.222",
    });

    expect(postedPayloads(client)).toStrictEqual([
      { channel: "C123", text: "Shared a Block Kit message", thread_ts: "171.222", blocks: [{ type: "divider" }] },
    ]);
  });

  it("ignores a value that is not a boolean", async () => {
    const client = createSlackSendTestClient();
    await sendMessageSlack("channel:C123", LINK_TEXT, {
      token: "xoxb-test",
      client,
      unfurlLinks: "false" as unknown as boolean,
      unfurlMedia: null as unknown as boolean,
    });

    expect(Object.keys(postedPayloads(client)[0] ?? {}).filter((key) => key.startsWith("unfurl"))).toEqual([]);
  });
});
