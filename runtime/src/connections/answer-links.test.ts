import { describe, expect, it } from "vitest";
import type { VaultHttpUsePolicy } from "../vault/types.js";
import { LEFT_OUT, tokenFreeLinkKeys, withoutTokenFreeLinks } from "./answer-links.js";
import { createByoOAuthConnectionAdapter } from "./byo-oauth/adapter.js";
import { BOX_DESCRIPTOR } from "./cloud-drive/box.js";
import { ONEDRIVE_DESCRIPTOR } from "./cloud-drive/onedrive.js";
import { providerRequest } from "./provider-request.js";

const DOWNLOAD = "@microsoft.graph.downloadUrl";
const LINK = "https://public.dm.files.1drv.com/y4mAbCd?download&psid=1"; // secret-scan-ok: a made-up link

/** A Graph folder listing as OneDrive answers it, compact and on one line. */
function graphListing(): string {
  return JSON.stringify({
    "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#users('me')/drive/root/children",
    value: [
      { [DOWNLOAD]: LINK, id: "1", name: "Book.xlsx", file: { mimeType: "application/vnd.ms-excel" } },
      { id: "2", name: "Documents", folder: { childCount: 3 } },
      { [DOWNLOAD]: `${LINK}&b`, id: "3", name: "notes.txt", webUrl: "https://onedrive.live.com/?id=3" },
    ],
  });
}

describe("token-free links in a provider's answer", () => {
  it("takes every named link out of a listing and leaves the rest of the answer as it was", () => {
    const kept = withoutTokenFreeLinks(graphListing(), [DOWNLOAD]);
    expect(kept.leftOut).toBe(2);
    expect(kept.cut).toBe(false);
    expect(kept.text).not.toContain("1drv.com");
    const parsed = JSON.parse(kept.text) as { value: Array<Record<string, unknown>> };
    expect(parsed.value.map((item) => item[DOWNLOAD])).toEqual([LEFT_OUT, undefined, LEFT_OUT]);
    // What an agent needs from a listing, and the link that opens the file only after signing in, stay.
    expect(parsed.value.map((item) => item.name)).toEqual(["Book.xlsx", "Documents", "notes.txt"]);
    expect(parsed.value[2]?.webUrl).toBe("https://onedrive.live.com/?id=3");
  });

  it("gives back the answer untouched when it holds none, or nothing is named", () => {
    const text = JSON.stringify({ value: [{ id: "2", name: "Documents" }] });
    expect(withoutTokenFreeLinks(text, [DOWNLOAD])).toEqual({ text, leftOut: 0, cut: false });
    expect(withoutTokenFreeLinks(graphListing(), [])).toEqual({ text: graphListing(), leftOut: 0, cut: false });
  });

  it("keeps the provider's spacing, and takes out a value that is an object or a list", () => {
    const text =
      '{\n  "id": "9",\n  "expiring_embed_link" : { "url": "https://app.box.com/preview/expiring_embed/x", "token": "t" },\n  "name": "a.pdf"\n}';
    const kept = withoutTokenFreeLinks(text, ["expiring_embed_link"]);
    expect(kept.text).toBe(
      `{\n  "id": "9",\n  "expiring_embed_link" : ${JSON.stringify(LEFT_OUT)},\n  "name": "a.pdf"\n}`,
    );
    const listed = withoutTokenFreeLinks('{"thumbnails":[{"small":{"url":"https://x/1"}}],"id":"1"}', ["thumbnails"]);
    expect(JSON.parse(listed.text)).toEqual({ thumbnails: LEFT_OUT, id: "1" });
  });

  it("leaves a named key with nothing in it as it was, and does not count it", () => {
    const text =
      '{"value":[{"id":"1","thumbnails":[]},{"id":"2","thumbnails":[ ]},{"id":"3","thumbnails":null},{"id":"4","thumbnails":[{"small":{"url":"https://x/1"}}]}]}';
    const kept = withoutTokenFreeLinks(text, ["thumbnails"]);
    expect(kept.leftOut).toBe(1);
    expect(JSON.parse(kept.text).value.map((item: { thumbnails: unknown }) => item.thumbnails)).toEqual([
      [],
      [],
      null,
      LEFT_OUT,
    ]);
  });

  it("never takes a string that only reads like a key for one", () => {
    const text = JSON.stringify({ name: `"${DOWNLOAD}": "${LINK}"`, note: DOWNLOAD, list: [DOWNLOAD, "x"] });
    expect(withoutTokenFreeLinks(text, [DOWNLOAD])).toEqual({ text, leftOut: 0, cut: false });
  });

  it("finds a key written with escapes, as JSON allows", () => {
    const text = '{"@microsoft.graph.downloadUr\\u006c":"https://x/1","id":"1"}';
    const kept = withoutTokenFreeLinks(text, [DOWNLOAD]);
    expect(kept.leftOut).toBe(1);
    expect(JSON.parse(kept.text)).toEqual({ [DOWNLOAD]: LEFT_OUT, id: "1" });
  });

  it("never hands over half a link from an answer cut short at the size limit, and says it cut there", () => {
    const whole = graphListing();
    const at = whole.indexOf(LINK) + 20;
    const kept = withoutTokenFreeLinks(whole.slice(0, at), [DOWNLOAD]);
    expect(kept.cut).toBe(true);
    expect(kept.text).not.toContain("1drv.com");
    expect(kept.text.endsWith('"value":[{')).toBe(true);
    // Cut inside a string that is not a link: the text before it is kept as it was.
    const elsewhere = whole.slice(0, whole.indexOf("Documents") + 3);
    const keptElsewhere = withoutTokenFreeLinks(elsewhere, [DOWNLOAD]);
    expect(keptElsewhere.text).not.toContain("1drv.com");
    expect(keptElsewhere.text.endsWith('"name":"Doc')).toBe(true);
  });

  it("applies a rule held to some paths only on those paths (case-insensitively)", () => {
    const rules = [{ keys: ["a"] }, { keys: ["url"], onPathsWith: "/thumbnails" }];
    expect(tokenFreeLinkKeys(rules, "/v1.0/me/drive/root/children")).toEqual(["a"]);
    expect(tokenFreeLinkKeys(rules, "/v1.0/me/drive/items/1/thumbnails")).toEqual(["a", "url"]);
    expect(tokenFreeLinkKeys(rules, "/v1.0/me/drive/items/1/Thumbnails")).toEqual(["a", "url"]);
  });
});

describe("a direct call to a provider's API", () => {
  const graph = ONEDRIVE_DESCRIPTOR.apiTargets!.find((target) => target.capability === "graph")!;
  const policy: VaultHttpUsePolicy = {
    protocol: "http",
    transport: "structured",
    scheme: "https",
    host: graph.host,
    port: 443,
    methods: ["GET", "POST"],
    pathPrefixes: [...graph.pathPrefixes],
    injection: { type: "bearer" },
    envAliases: [],
    allowPrivateNetwork: false,
    allowSameOriginRedirects: false,
    maxRequestBytes: 1024,
    maxResponseBytes: 1024 * 1024,
    responseMode: "full",
  };
  const call = (
    body: string,
    tokenFreeLinks = graph.tokenFreeLinks,
    request: { method: string; path: string } = { method: "GET", path: "/v1.0/me/drive/root/children" },
  ) =>
    providerRequest({
      policy,
      input: {
        connectionRef: { source: "connection", provider: "player-one", adapter: "onedrive", id: "item-1" },
        capability: "graph",
        ...request,
        caller: { sessionKey: "agent:main:chat-1", agentId: "main" },
      },
      token: async () => "short-lived-token", // secret-scan-ok: a test fixture
      fetch: (async () =>
        new Response(body, { status: 200, headers: { "Content-Type": "application/json" } })) as never,
      tokenFreeLinks,
    });

  it("reaches the agent with no OneDrive link that opens a file without the connection", async () => {
    const answered = await call(graphListing());
    expect(answered.body).not.toContain("1drv.com");
    expect(answered.linksLeftOut).toBe(2);
    expect(answered.truncated).toBe(false);
    expect(answered.bytes).toBe(Buffer.byteLength(graphListing()));
  });

  it("takes out OneDrive's thumbnails, which open with a token of their own, expanded or asked for directly", async () => {
    const expanded = JSON.stringify({
      value: [
        {
          id: "1",
          name: "photo.jpg",
          thumbnails: [{ id: "0", small: { url: "https://westeurope1-mediap.svc.ms/t?x=1" } }],
        },
      ],
    });
    const listed = await call(expanded);
    expect(listed.body).not.toContain("svc.ms");
    expect(JSON.parse(listed.body!).value[0]).toEqual({ id: "1", name: "photo.jpg", thumbnails: LEFT_OUT });

    const keys = tokenFreeLinkKeys(graph.tokenFreeLinks!, "/v1.0/me/drive/items/1/thumbnails");
    const direct = withoutTokenFreeLinks(
      JSON.stringify({
        value: [
          {
            id: "0",
            small: { height: 96, width: 96, url: "https://x.svc.ms/1" },
            large: { url: "https://x.svc.ms/2" },
          },
        ],
      }),
      keys,
    );
    expect(direct.leftOut).toBe(2);
    expect(direct.text).not.toContain("svc.ms");
    // A key named url anywhere else in Graph's answers is left as it was.
    expect(tokenFreeLinkKeys(graph.tokenFreeLinks!, "/v1.0/me/drive/root/children")).not.toContain("url");
  });

  it("takes out the viewer links of OneDrive's preview call, which open the file with no sign-in", async () => {
    const preview = JSON.stringify({
      getUrl: "https://onedrive.live.com/embed?resid=ABC&authkey=opaque", // secret-scan-ok: a made-up link
      postParameters: "param1=value&param2=another%20value",
      postUrl: "https://contoso.sharepoint.com/_layouts/15/embed_by_post",
      webUrl: "https://contoso.sharepoint.com/item",
    });
    const answered = await call(preview, graph.tokenFreeLinks, {
      method: "POST",
      path: "/v1.0/me/drive/items/1/preview",
    });
    expect(answered.body).not.toContain("authkey");
    expect(answered.body).not.toContain("param1");
    expect(answered.body).not.toContain("embed_by_post");
    expect(answered.linksLeftOut).toBe(3);
    expect(JSON.parse(answered.body!)).toEqual({
      getUrl: LEFT_OUT,
      postParameters: LEFT_OUT,
      postUrl: LEFT_OUT,
      webUrl: "https://contoso.sharepoint.com/item",
    });
    // Under a drive id too, and only on the preview call: these keys anywhere else are left as they were.
    expect(tokenFreeLinkKeys(graph.tokenFreeLinks!, "/v1.0/drives/b!x/items/1/Preview")).toEqual(
      expect.arrayContaining(["getUrl", "postUrl", "postParameters"]),
    );
    const listingKeys = tokenFreeLinkKeys(graph.tokenFreeLinks!, "/v1.0/me/drive/root/children");
    expect(listingKeys).not.toContain("getUrl");
    expect(listingKeys).not.toContain("postUrl");
    expect(listingKeys).not.toContain("postParameters");
  });

  it("leaves an API whose answers hold no such link as it was", async () => {
    const answered = await call(graphListing(), []);
    expect(answered.body).toBe(graphListing());
    expect(answered).not.toHaveProperty("linksLeftOut");
  });

  it("names the links of each provider that answers with them and carries them onto the Vault HTTP use policy", () => {
    expect(graph.tokenFreeLinks?.flatMap((rule) => rule.keys)).toContain(DOWNLOAD);
    const box = BOX_DESCRIPTOR.apiTargets!.find((target) => target.capability === "api")!;
    expect(box.tokenFreeLinks?.flatMap((rule) => rule.keys)).toEqual(["expiring_embed_link", "download_url"]);

    const dummyDeps = { deliver: {} as never };
    const oneDriveUse = createByoOAuthConnectionAdapter(ONEDRIVE_DESCRIPTOR, dummyDeps).use({ capability: "graph" });
    expect(oneDriveUse.policy.protocol === "http" && oneDriveUse.policy.tokenFreeLinks).toEqual([
      { keys: ["@microsoft.graph.downloadUrl", "@content.downloadUrl", "thumbnails"] },
      { keys: ["url"], onPathsWith: "/thumbnails" },
      { keys: ["getUrl", "postUrl", "postParameters"], onPathsWith: "/preview" },
    ]);
    const boxUse = createByoOAuthConnectionAdapter(BOX_DESCRIPTOR, dummyDeps).use({ capability: "api" });
    expect(boxUse.policy.protocol === "http" && boxUse.policy.tokenFreeLinks).toEqual([
      { keys: ["expiring_embed_link", "download_url"] },
    ]);
  });
});
