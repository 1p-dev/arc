import fs from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { integrityOf } from "./control-ui-asset-integrity.js";
import type { UiAssetOriginGate } from "./control-ui-asset-origin-check.js";
import { computeInlineScriptHashes } from "./control-ui-csp.js";
import { handleControlUiHttpRequest } from "./control-ui.js";
import { makeMockHttpResponse } from "./test-http-response.js";

const ORIGIN = "https://assets.example.com";
const ENTRY = "/assets/index-AbCd1234.js";
const INDEX_HTML = `<!doctype html>
<html><head>
<script type="module" crossorigin src="${ENTRY}"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor-react-d3XmftN4.js">
<link rel="stylesheet" crossorigin href="/assets/index-Zz_9-xYw.css">
<link rel="manifest" href="/__branding__/manifest.webmanifest" />
</head><body><script>document.documentElement.dataset.boot = "1";</script></body></html>
`;

/** The bundle's own copies of the three files the page loads by tag, and the digests the tags must carry. */
const FILES: Record<string, string> = {
  [ENTRY]: "export {};\n",
  "/assets/vendor-react-d3XmftN4.js": "export const react = 1;\n",
  "/assets/index-Zz_9-xYw.css": "body { color: black; }\n",
};
const SRI = (asset: string) => integrityOf(Buffer.from(FILES[asset] ?? ""));

/** A gate in a fixed state: `origin` once checked for ENTRY, or never. */
function gate(verified: boolean): UiAssetOriginGate {
  return { originFor: (entry) => (verified && entry === ENTRY ? ORIGIN : null) };
}

let root = "";
beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-ui-origin-http-"));
  await fs.writeFile(path.join(root, "index.html"), INDEX_HTML);
  await fs.mkdir(path.join(root, "assets"));
  for (const [asset, body] of Object.entries(FILES)) {
    await fs.writeFile(path.join(root, asset), body);
  }
});
afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

function serve(params: { url: string; assetOrigin?: UiAssetOriginGate; ifNoneMatch?: string }) {
  const { res, setHeader, end } = makeMockHttpResponse();
  const req = {
    url: params.url,
    method: "GET",
    headers: params.ifNoneMatch ? { "if-none-match": params.ifNoneMatch } : {},
  } as unknown as IncomingMessage;
  handleControlUiHttpRequest(req, res, {
    root: { kind: "resolved", path: root, ...(params.assetOrigin ? { assetOrigin: params.assetOrigin } : {}) },
  });
  const header = (name: string) => {
    const calls = setHeader.mock.calls.filter((call) => call[0] === name);
    return calls.length ? String(calls[calls.length - 1]?.[1]) : undefined;
  };
  const sent = end.mock.calls[0]?.[0];
  return {
    status: res.statusCode,
    body: sent === undefined ? undefined : String(sent),
    csp: header("Content-Security-Policy"),
    etag: header("ETag"),
  };
}

describe("index.html with a UI asset origin", () => {
  it.each(["/", "/chat/some-chat", "/no-such-page"])(
    "is byte-identical to today, CSP and ETag included, when unset or not yet checked (%s)",
    (url) => {
      const today = serve({ url });
      expect(today.body).toBe(INDEX_HTML);
      expect(serve({ url, assetOrigin: gate(false) })).toEqual(today);
    },
  );

  it.each(["/", "/chat/some-chat", "/no-such-page"])("points the document at the origin once checked (%s)", (url) => {
    const today = serve({ url });
    const served = serve({ url, assetOrigin: gate(true) });
    expect(served.status).toBe(today.status);
    // Each tag carries the digest of this gateway's own copy, so a file the origin swapped fails in the browser.
    expect(served.body).toContain(
      `<script type="module" crossorigin src="${ORIGIN}${ENTRY}" integrity="${SRI(ENTRY)}"></script>`,
    );
    expect(served.body).toContain(
      `<link rel="modulepreload" crossorigin href="${ORIGIN}/assets/vendor-react-d3XmftN4.js" integrity="${SRI("/assets/vendor-react-d3XmftN4.js")}">`,
    );
    expect(served.body).toContain(
      `<link rel="stylesheet" crossorigin href="${ORIGIN}/assets/index-Zz_9-xYw.css" integrity="${SRI("/assets/index-Zz_9-xYw.css")}">`,
    );
    expect(served.body).toContain(`href="/__branding__/manifest.webmanifest"`);
    expect(served.body).not.toMatch(/(src|href)="\/assets\//);
  });

  it("sends a CSP whose hashes are those of the document sent, with the origin where assets load", () => {
    const served = serve({ url: "/", assetOrigin: gate(true) });
    const hashes = computeInlineScriptHashes(served.body ?? "");
    expect(hashes).toHaveLength(1);
    const scriptSrc = served.csp?.split("; ").find((d) => d.startsWith("script-src ")) ?? "";
    // Scoped to the origin's /assets/, nothing else on that host.
    expect(scriptSrc.split(" ")).toEqual(expect.arrayContaining([`'${hashes[0]}'`, `${ORIGIN}/assets/`]));
    expect(scriptSrc.split(" ")).not.toContain(ORIGIN);
    for (const name of ["style-src", "font-src", "connect-src", "media-src"]) {
      expect(
        served.csp
          ?.split("; ")
          .find((d) => d.startsWith(`${name} `))
          ?.split(" "),
      ).toContain(`${ORIGIN}/assets/`);
    }
  });

  it("serves the page as today when a file a tag loads has no digest here", async () => {
    const css = path.join(root, "assets", "index-Zz_9-xYw.css");
    await fs.rename(css, `${css}.away`);
    try {
      const today = serve({ url: "/" });
      expect(serve({ url: "/", assetOrigin: gate(true) })).toEqual(today);
      expect(today.body).toBe(INDEX_HTML);
    } finally {
      await fs.rename(`${css}.away`, css);
    }
  });

  it("gives the rewritten document its own ETag, so neither copy is revalidated as the other", () => {
    const today = serve({ url: "/" });
    const served = serve({ url: "/", assetOrigin: gate(true) });
    expect(served.etag).toBeDefined();
    expect(served.etag).not.toBe(today.etag);
    // A browser holding today's copy gets the new document in full, not a 304 under the new CSP.
    const stale = serve({ url: "/", assetOrigin: gate(true), ifNoneMatch: today.etag });
    expect(stale.status).toBe(200);
    expect(stale.body).toContain(ORIGIN);
    // And after a fallback, the CDN copy is not revalidated under a CSP that no longer lists the origin.
    const back = serve({ url: "/", ifNoneMatch: served.etag });
    expect(back.status).toBe(200);
    expect(back.body).toBe(INDEX_HTML);
    // Each copy still revalidates as itself.
    expect(serve({ url: "/", assetOrigin: gate(true), ifNoneMatch: served.etag }).status).toBe(304);
  });

  it("leaves the gateway's own asset files as they were", () => {
    const today = serve({ url: ENTRY });
    expect(serve({ url: ENTRY, assetOrigin: gate(true) })).toEqual(today);
    expect(today.body).toBe("export {};\n");
  });
});
