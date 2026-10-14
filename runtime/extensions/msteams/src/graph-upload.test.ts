import { describe, expect, it, vi } from "vitest";
import { withFetchPreconnect } from "../../../test/helpers/extensions/fetch-mock.js";
import {
  MSTeamsFileNotSentError,
  resolveGraphChatId,
  resolveMSTeamsUploadFolder,
  sanitizeMSTeamsUploadFilename,
  uploadAndShareSharePoint,
  uploadMSTeamsConversationFile,
  uploadToSharePoint,
} from "./graph-upload.js";

describe("graph upload helpers", () => {
  const tokenProvider = {
    getAccessToken: vi.fn(async () => "graph-token"),
  };

  it("uploads to SharePoint with the site drive path", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "item-2", webUrl: "https://example.com/2", name: "b.txt" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await uploadToSharePoint({
      buffer: Buffer.from("world"),
      filename: "b.txt",
      siteId: "site-123",
      conversationId: "19:chat-a@thread.v2",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });

    const folder = resolveMSTeamsUploadFolder("19:chat-a@thread.v2");
    expect(fetchFn).toHaveBeenCalledWith(
      `https://graph.microsoft.com/v1.0/sites/site-123/drive/root:/PlayerOneShared/${folder}/b.txt:/content?@microsoft.graph.conflictBehavior=rename`,
      expect.objectContaining({
        method: "PUT",
        headers: expect.objectContaining({
          Authorization: "Bearer graph-token",
          "Content-Type": "application/octet-stream",
        }),
      }),
    );
    expect(result).toEqual({
      id: "item-2",
      webUrl: "https://example.com/2",
      name: "b.txt",
    });
  });

  it("rejects upload responses missing required fields", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ id: "item-3" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(
      uploadToSharePoint({
        buffer: Buffer.from("world"),
        filename: "bad.txt",
        siteId: "site-123",
        conversationId: "19:chat-a@thread.v2",
        tokenProvider,
        fetchFn: withFetchPreconnect(fetchFn),
      }),
    ).rejects.toThrow("SharePoint upload response missing required fields");
  });
});

describe("resolveGraphChatId", () => {
  const tokenProvider = {
    getAccessToken: vi.fn(async () => "graph-token"),
  };

  it("returns the ID directly when it already starts with 19:", async () => {
    const fetchFn = vi.fn();
    const result = await resolveGraphChatId({
      botFrameworkConversationId: "19:abc123@thread.tacv2",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });
    // Should short-circuit without making any API call
    expect(fetchFn).not.toHaveBeenCalled();
    expect(result).toBe("19:abc123@thread.tacv2");
  });

  it("resolves personal DM chat ID via Graph API using user AAD object ID", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [{ id: "19:dm-chat-id@unq.gbl.spaces" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await resolveGraphChatId({
      botFrameworkConversationId: "a:1abc_bot_framework_dm_id",
      userAadObjectId: "user-aad-object-id-123",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });

    expect(fetchFn).toHaveBeenCalledWith(
      expect.stringContaining("/me/chats"),
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer graph-token" }),
      }),
    );
    const firstCall = fetchFn.mock.calls[0];
    if (!firstCall) {
      throw new Error("expected Graph chat lookup request");
    }
    const [callUrlRaw] = firstCall as unknown as [string, RequestInit?];
    const callUrl = new URL(callUrlRaw);
    expect(callUrl.origin).toBe("https://graph.microsoft.com");
    expect(callUrl.pathname).toBe("/v1.0/me/chats");
    expect(callUrl.searchParams.get("$filter")).toBe(
      "chatType eq 'oneOnOne' and members/any(m:m/microsoft.graph.aadUserConversationMember/userId eq 'user-aad-object-id-123')",
    );
    expect(callUrl.searchParams.get("$select")).toBe("id");
    expect(result).toBe("19:dm-chat-id@unq.gbl.spaces");
  });

  it("resolves personal DM chat ID without user AAD object ID (lists all 1:1 chats)", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [{ id: "19:fallback-chat@unq.gbl.spaces" }] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await resolveGraphChatId({
      botFrameworkConversationId: "8:orgid:user-object-id",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });

    expect(fetchFn).toHaveBeenCalledOnce();
    expect(result).toBe("19:fallback-chat@unq.gbl.spaces");
  });

  it("returns null when Graph API returns no chats", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response(JSON.stringify({ value: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await resolveGraphChatId({
      botFrameworkConversationId: "a:1unknown_dm",
      userAadObjectId: "some-user",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });

    expect(result).toBeNull();
  });

  it("returns null when Graph API call fails", async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response("Unauthorized", {
          status: 401,
          headers: { "content-type": "text/plain" },
        }),
    );

    const result = await resolveGraphChatId({
      botFrameworkConversationId: "a:1some_dm_id",
      userAadObjectId: "some-user",
      tokenProvider,
      fetchFn: withFetchPreconnect(fetchFn),
    });

    expect(result).toBeNull();
  });
});

describe("SharePoint uploads are scoped to their conversation", () => {
  const tokenProvider = { getAccessToken: vi.fn(async () => "graph-token") };

  function recordingGraph(overrides: { members?: Response } = {}) {
    const calls: Array<{ url: string; method: string; body?: string }> = [];
    const fetchFn = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      calls.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      if (url.includes("/members")) {
        return (
          overrides.members ??
          new Response(JSON.stringify({ value: [{ userId: "aad-1" }, { userId: "aad-2" }] }), { status: 200 })
        );
      }
      if (url.includes(":/content")) {
        return new Response(JSON.stringify({ id: "item-9", webUrl: "https://sp.example/9", name: "report.pdf" }), {
          status: 200,
        });
      }
      if (url.includes("/createLink")) {
        return new Response(JSON.stringify({ link: { webUrl: "https://sp.example/share/9" } }), { status: 200 });
      }
      return new Response(
        JSON.stringify({ eTag: '"{GUID-9},1"', webDavUrl: "https://sp.example/dav/report.pdf", name: "report.pdf" }),
        { status: 200 },
      );
    });
    return { calls, fetchFn: withFetchPreconnect(fetchFn) };
  }

  it("never puts two chats' same-named files at one path, and never replaces an earlier upload", async () => {
    const a = recordingGraph();
    const b = recordingGraph();
    for (const [graph, conversationId] of [
      [a, "19:chat-a@thread.v2"],
      [b, "19:chat-b@thread.v2"],
    ] as const) {
      await uploadToSharePoint({
        buffer: Buffer.from("x"),
        filename: "report.pdf",
        siteId: "site-1",
        conversationId,
        tokenProvider,
        fetchFn: graph.fetchFn,
      });
    }
    const [putA] = a.calls;
    const [putB] = b.calls;
    expect(putA?.url).not.toBe(putB?.url);
    // A clash inside one chat is renamed by Graph, never replaced.
    expect(putA?.url).toContain("conflictBehavior=rename");
    expect(putB?.url).toContain("conflictBehavior=rename");
  });

  it("keeps a hostile file name inside its conversation's folder", async () => {
    for (const hostile of ["../../Shared Documents/payroll.xlsx", "..\\..\\x.txt", "..", "a?b#c%d.txt"]) {
      const graph = recordingGraph();
      await uploadToSharePoint({
        buffer: Buffer.from("x"),
        filename: hostile,
        siteId: "site-1",
        conversationId: "19:chat-a@thread.v2",
        tokenProvider,
        fetchFn: graph.fetchFn,
      });
      const folder = resolveMSTeamsUploadFolder("19:chat-a@thread.v2");
      const url = graph.calls[0]?.url ?? "";
      const segment = url.slice(url.indexOf(`/PlayerOneShared/${folder}/`) + `/PlayerOneShared/${folder}/`.length);
      const name = segment.slice(0, segment.indexOf(":/content"));
      expect(url).toContain(`/PlayerOneShared/${folder}/`);
      expect(decodeURIComponent(name)).toBe(sanitizeMSTeamsUploadFilename(hostile));
      expect(decodeURIComponent(name)).not.toMatch(/[\\/]|^\.+$|[?#%]/);
    }
  });

  it("refuses a group chat file when the chat's members cannot be read, before uploading anything", async () => {
    const graph = recordingGraph({ members: new Response("Forbidden", { status: 403, statusText: "Forbidden" }) });

    const sent = uploadAndShareSharePoint({
      buffer: Buffer.from("x"),
      filename: "report.pdf",
      tokenProvider,
      siteId: "site-1",
      conversationId: "19:group@thread.v2",
      chatId: "19:group@thread.v2",
      usePerUserSharing: true,
      fetchFn: graph.fetchFn,
    });

    // Property first: nothing was uploaded and no link was made, organisation-wide or otherwise.
    await expect(sent).rejects.toBeInstanceOf(MSTeamsFileNotSentError);
    expect(graph.calls.map((call) => call.url).filter((url) => !url.includes("/members"))).toEqual([]);
    await expect(sent).rejects.toThrow(/report\.pdf.*not sent.*ChatMember\.Read\.All/s);
  });

  it("refuses a group chat file when the member list is empty or the chat id is unknown", async () => {
    const empty = recordingGraph({ members: new Response(JSON.stringify({ value: [] }), { status: 200 }) });
    await expect(
      uploadAndShareSharePoint({
        buffer: Buffer.from("x"),
        filename: "report.pdf",
        tokenProvider,
        siteId: "site-1",
        conversationId: "19:group@thread.v2",
        chatId: "19:group@thread.v2",
        usePerUserSharing: true,
        fetchFn: empty.fetchFn,
      }),
    ).rejects.toBeInstanceOf(MSTeamsFileNotSentError);
    const noChat = recordingGraph();
    await expect(
      uploadAndShareSharePoint({
        buffer: Buffer.from("x"),
        filename: "report.pdf",
        tokenProvider,
        siteId: "site-1",
        conversationId: "19:group@thread.v2",
        usePerUserSharing: true,
        fetchFn: noChat.fetchFn,
      }),
    ).rejects.toBeInstanceOf(MSTeamsFileNotSentError);
    expect([...empty.calls, ...noChat.calls].some((call) => call.method === "PUT")).toBe(false);
  });

  it("limits a group chat link to the chat's members", async () => {
    const graph = recordingGraph();
    await uploadAndShareSharePoint({
      buffer: Buffer.from("x"),
      filename: "report.pdf",
      tokenProvider,
      siteId: "site-1",
      conversationId: "19:group@thread.v2",
      chatId: "19:group@thread.v2",
      usePerUserSharing: true,
      fetchFn: graph.fetchFn,
    });
    const link = graph.calls.find((call) => call.url.includes("/createLink"));
    expect(JSON.parse(link?.body ?? "{}")).toEqual({
      type: "view",
      scope: "users",
      recipients: [{ objectId: "aad-1" }, { objectId: "aad-2" }],
    });
  });

  it("refuses a group or channel file without a SharePoint site, without calling Graph", async () => {
    const graph = recordingGraph();
    await expect(
      uploadMSTeamsConversationFile({
        buffer: Buffer.from("x"),
        filename: "report.pdf",
        tokenProvider,
        conversationId: "19:room@thread.tacv2",
        conversationType: "channel",
        fetchFn: graph.fetchFn,
      }),
    ).rejects.toThrow(/report\.pdf.*not sent.*sharePointSiteId/s);
    expect(graph.calls).toEqual([]);
  });
});
