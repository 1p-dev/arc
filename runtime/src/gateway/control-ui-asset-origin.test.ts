import { describe, expect, it } from "vitest";
import {
  addAssetIntegrity,
  findIndexHtmlEntryScript,
  resolveUiAssetOriginSetting,
  rewriteIndexHtmlAssetUrls,
  UI_ASSET_ORIGIN_ENV,
} from "./control-ui-asset-origin.js";
import { buildControlUiCspHeader, computeInlineScriptHashes, parseUiAssetOrigin } from "./control-ui-csp.js";

const ORIGIN = "https://assets.example.com";

/** The shape Vite writes: a comment naming a script, an inline script, a style block, and the asset tags. */
const INDEX_HTML = `<!doctype html>
<html><head>
<!-- the boot splash <script> below is hashed into the CSP; src="/assets/never.js" here is text -->
<link rel="manifest" href="/__branding__/manifest.webmanifest" />
<link rel="icon" href="/__branding__/favicon.ico" />
<style id="app-loader-style">#app-loader { background: url("/assets/splash.png"); }</style>
<script type="module" crossorigin src="/assets/index-AbCd1234.js"></script>
<link rel="modulepreload" crossorigin href="/assets/vendor-react-d3XmftN4.js">
<link rel="stylesheet" crossorigin href='/assets/index-Zz_9-xYw.css'>
</head><body>
<script>window.__loader = 'src="/assets/inline.js"'; navigator.serviceWorker?.register("/sw.js");</script>
<img src="/assets/logo-AAAAAAAA.svg"><a href="/assets-guide">guide</a>
</body></html>
`;

describe("parseUiAssetOrigin", () => {
  it("takes an https origin alone, with a port", () => {
    expect(parseUiAssetOrigin(ORIGIN)).toEqual({ ok: true, origin: ORIGIN });
    expect(parseUiAssetOrigin(" https://cdn.example.com:8443 ")).toEqual({
      ok: true,
      origin: "https://cdn.example.com:8443",
    });
  });

  it.each([
    ["http://assets.example.com", "not https"],
    ["https://assets.example.com/", "trailing slash"],
    ["https://assets.example.com/assets", "a path"],
    ["https://assets.example.com?v=1", "a query"],
    ["https://assets.example.com#x", "a fragment"],
    ["https://user:pw@assets.example.com", "credentials"],
    ["https://Assets.example.com", "upper case"],
    ["assets.example.com", "no scheme"],
    ["", "empty"],
    ["javascript:alert(1)", "another scheme"],
  ])("refuses %s (%s)", (value) => {
    expect(parseUiAssetOrigin(value).ok).toBe(false);
  });

  // Each of these parses as a URL whose origin is the input itself, and each would end or split a CSP source list.
  it.each([
    "https://a.example.com;script-src",
    "https://a.example.com,b",
    "https://a.example.com%3Bx",
    "https://a.example.com'x",
    "https://[::1]",
    'https://a.example.com"onload=x',
  ])("refuses the CSP-breaking host %s", (value) => {
    expect(parseUiAssetOrigin(value).ok).toBe(false);
  });
});

describe("resolveUiAssetOriginSetting", () => {
  it("is unset when neither the environment nor the config holds a value", () => {
    expect(resolveUiAssetOriginSetting({ env: {}, configValue: undefined })).toEqual({ kind: "unset" });
    expect(resolveUiAssetOriginSetting({ env: { [UI_ASSET_ORIGIN_ENV]: "  " }, configValue: "" })).toEqual({
      kind: "unset",
    });
  });

  it("lets the environment win over the config", () => {
    expect(
      resolveUiAssetOriginSetting({ env: { [UI_ASSET_ORIGIN_ENV]: ORIGIN }, configValue: "https://other.example.com" }),
    ).toEqual({ kind: "set", origin: ORIGIN, source: "env" });
    expect(resolveUiAssetOriginSetting({ env: {}, configValue: ORIGIN })).toEqual({
      kind: "set",
      origin: ORIGIN,
      source: "config",
    });
  });

  it("does not fall through to the config when the environment's value is invalid", () => {
    const setting = resolveUiAssetOriginSetting({
      env: { [UI_ASSET_ORIGIN_ENV]: "https://assets.example.com/" },
      configValue: ORIGIN,
    });
    expect(setting).toMatchObject({ kind: "invalid", source: "env" });
  });
});

describe("rewriteIndexHtmlAssetUrls", () => {
  const rewritten = rewriteIndexHtmlAssetUrls(INDEX_HTML, ORIGIN);

  it("points every tag's /assets/ reference at the origin", () => {
    expect(rewritten).toContain(`<script type="module" crossorigin src="${ORIGIN}/assets/index-AbCd1234.js">`);
    expect(rewritten).toContain(
      `<link rel="modulepreload" crossorigin href="${ORIGIN}/assets/vendor-react-d3XmftN4.js">`,
    );
    expect(rewritten).toContain(`<link rel="stylesheet" crossorigin href='${ORIGIN}/assets/index-Zz_9-xYw.css'>`);
    expect(rewritten).toContain(`<img src="${ORIGIN}/assets/logo-AAAAAAAA.svg">`);
  });

  it("leaves the install's own paths, comments, style blocks and inline script bodies as they are", () => {
    expect(rewritten).toContain(`href="/__branding__/manifest.webmanifest"`);
    expect(rewritten).toContain(`<a href="/assets-guide">`);
    expect(rewritten).toContain(`src="/assets/never.js" here is text`);
    expect(rewritten).toContain(`url("/assets/splash.png")`);
    expect(rewritten).toContain(`window.__loader = 'src="/assets/inline.js"'`);
    expect(rewritten).toContain(`register("/sw.js")`);
  });

  it("keeps the inline-script hashes, so the CSP pins the same scripts", () => {
    expect(computeInlineScriptHashes(rewritten)).toEqual(computeInlineScriptHashes(INDEX_HTML));
    expect(computeInlineScriptHashes(rewritten)).toHaveLength(1);
  });

  it("changes nothing in a document with no asset references", () => {
    const plain = "<html><head><script>1</script></head></html>";
    expect(rewriteIndexHtmlAssetUrls(plain, ORIGIN)).toBe(plain);
  });
});

describe("addAssetIntegrity", () => {
  const digests: Record<string, string> = {
    "/assets/index-AbCd1234.js": "sha256-ENTRY",
    "/assets/vendor-react-d3XmftN4.js": "sha256-VENDOR",
    "/assets/index-Zz_9-xYw.css": "sha256-CSS",
  };
  const withSri = addAssetIntegrity(INDEX_HTML, (asset) => digests[asset] ?? null);

  it("puts this bundle's digest on the entry, the modulepreload and the stylesheet links", () => {
    expect(withSri).toContain(
      `<script type="module" crossorigin src="/assets/index-AbCd1234.js" integrity="sha256-ENTRY"></script>`,
    );
    expect(withSri).toContain(
      `<link rel="modulepreload" crossorigin href="/assets/vendor-react-d3XmftN4.js" integrity="sha256-VENDOR">`,
    );
    expect(withSri).toContain(
      `<link rel="stylesheet" crossorigin href='/assets/index-Zz_9-xYw.css' integrity="sha256-CSS">`,
    );
  });

  it("adds crossorigin where a tag has none, since integrity on a cross-origin file needs CORS", () => {
    const html = `<link rel="stylesheet" href="/assets/index-Zz_9-xYw.css" /><script type="module" src="/assets/index-AbCd1234.js"></script>`;
    expect(addAssetIntegrity(html, (asset) => digests[asset] ?? null)).toBe(
      `<link rel="stylesheet" href="/assets/index-Zz_9-xYw.css" integrity="sha256-CSS" crossorigin/><script type="module" src="/assets/index-AbCd1234.js" integrity="sha256-ENTRY" crossorigin></script>`,
    );
  });

  it("leaves other tags, comments, inline scripts and the install's own paths alone, so the hashes hold", () => {
    expect(withSri).toContain(`<link rel="manifest" href="/__branding__/manifest.webmanifest" />`);
    expect(withSri).toContain(`<img src="/assets/logo-AAAAAAAA.svg">`);
    expect(withSri).toContain(`src="/assets/never.js" here is text`);
    expect(computeInlineScriptHashes(withSri ?? "")).toEqual(computeInlineScriptHashes(INDEX_HTML));
  });

  it("is null when any of those files has no digest here, so the page is not pointed at the origin", () => {
    expect(
      addAssetIntegrity(INDEX_HTML, (asset) => (asset.endsWith(".css") ? null : (digests[asset] ?? null))),
    ).toBeNull();
  });

  it("keeps an integrity a tag already carries", () => {
    const html = `<script type="module" src="/assets/index-AbCd1234.js" integrity="sha256-KEPT"></script>`;
    expect(addAssetIntegrity(html, () => "sha256-OTHER")).toBe(html);
  });
});

describe("findIndexHtmlEntryScript", () => {
  it("finds the module entry, not a script named in a comment or an inline body", () => {
    expect(findIndexHtmlEntryScript(INDEX_HTML)).toBe("/assets/index-AbCd1234.js");
  });

  it("is null without a module script under /assets/", () => {
    expect(findIndexHtmlEntryScript("<script src='/assets/a.js'></script>")).toBeNull();
    expect(findIndexHtmlEntryScript('<script type="module" src="/other/a.js"></script>')).toBeNull();
    expect(findIndexHtmlEntryScript('<!-- <script type="module" src="/assets/a.js"></script> -->')).toBeNull();
  });
});

describe("control-ui-csp.ts imports nothing of the runtime", () => {
  // The UI image's policy stage copies it file by file, and the CSP gate's stand-in server loads it under
  // node --experimental-strip-types, which cannot resolve a `.js` import of a `.ts` file.
  it("has no relative import", async () => {
    const { readFile } = await import("node:fs/promises");
    const source = await readFile(new URL("./control-ui-csp.ts", import.meta.url), "utf8");
    expect(source.match(/^import .* from "\.{1,2}\//gmu) ?? []).toEqual([]);
  });
});

describe("buildControlUiCspHeader with an asset origin", () => {
  const directives = (csp: string) => new Map(csp.split("; ").map((d) => [d.split(" ")[0], d] as const));

  it("is the same policy as before when no origin is given", () => {
    const before = buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"] });
    expect(buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"], assetOrigin: null })).toBe(before);
    expect(buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"], assetOrigin: undefined })).toBe(before);
    expect(before).not.toContain("example.com");
  });

  it("adds the origin to every directive an asset loads under, and to no other", () => {
    const csp = directives(buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"], assetOrigin: ORIGIN }));
    for (const name of ["script-src", "style-src", "font-src", "connect-src", "media-src"]) {
      // Scoped to the origin's /assets/: nothing else on that host may load.
      expect(csp.get(name)?.split(" ")).toContain(`${ORIGIN}/assets/`);
      expect(csp.get(name)?.split(" ")).not.toContain(ORIGIN);
    }
    for (const name of ["default-src", "frame-src", "frame-ancestors", "object-src", "base-uri", "img-src"]) {
      expect(csp.get(name)).not.toContain(ORIGIN);
    }
    expect(csp.has("worker-src")).toBe(false);
    expect(csp.get("script-src")).toContain("'sha256-abc'");
  });

  it("drops an origin that is not one, rather than writing it into the policy", () => {
    const before = buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"] });
    expect(
      buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"], assetOrigin: "https://a.example.com;x" }),
    ).toBe(before);
    expect(buildControlUiCspHeader({ inlineScriptHashes: ["sha256-abc"], assetOrigin: "https: 'unsafe-eval'" })).toBe(
      before,
    );
  });
});
