import { describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import {
  parsePublicUrl,
  readConfiguredPublicUrl,
  readEnvironmentPublicUrlName,
  resolvePublicOrigin,
} from "./public-url.js";

const withPublicUrl = (publicUrl: unknown) => () => ({ gateway: { publicUrl } }) as unknown as PlayerOneConfig;

describe("parsePublicUrl", () => {
  it.each([
    { input: "https://owner.example.com", url: "https://owner.example.com" },
    { input: "  https://owner.example.com/  ", url: "https://owner.example.com" },
    { input: "https://OWNER.Example.com", url: "https://owner.example.com" },
    { input: "https://owner.example.com:8443", url: "https://owner.example.com:8443" },
    { input: "https://owner.example.com:443", url: "https://owner.example.com" },
    { input: "http://127.0.0.1:18789", url: "http://127.0.0.1:18789" },
    { input: "https://xn--80ak6aa92e.com", url: "https://xn--80ak6aa92e.com" },
    // Dot segments, encoded or not, resolve away before the path is checked,
    // so what is kept is the bare origin and nothing of the traversal.
    { input: "https://owner.example.com/%2e%2e/", url: "https://owner.example.com" },
    { input: "https://owner.example.com/a/../", url: "https://owner.example.com" },
  ])("takes $input as $url", ({ input, url }) => {
    expect(parsePublicUrl(input)).toEqual({ ok: true, url });
  });

  // Every refusal is a value the platform, or a hand edit, could plausibly
  // send. Anything taken here becomes the address OAuth callbacks, webhook
  // URLs, share links and the browser origin check are built on.
  it.each([
    { name: "a non-string", input: 42 },
    { name: "null", input: null },
    { name: "an object", input: { url: "https://owner.example.com" } },
    { name: "an empty string", input: "   " },
    { name: "a bare host", input: "owner.example.com" },
    { name: "a relative path", input: "/owner" },
    { name: "a javascript URL", input: "javascript:alert(1)" },
    { name: "a data URL", input: "data:text/html,<script>alert(1)</script>" },
    { name: "a file URL", input: "file:///etc/passwd" },
    { name: "a WebSocket URL", input: "wss://owner.example.com" },
    { name: "credentials", input: "https://user:pass@owner.example.com" },
    { name: "a username alone", input: "https://user@owner.example.com" },
    { name: "a path", input: "https://owner.example.com/app" },
    { name: "a traversal path", input: "https://owner.example.com/../../etc" },
    { name: "a query", input: "https://owner.example.com?next=https://evil.test" },
    { name: "a fragment", input: "https://owner.example.com#x" },
    { name: "the IPv4 bind address", input: "http://0.0.0.0:18789" },
    { name: "the IPv6 bind address", input: "http://[::]:18789" },
    { name: "the long IPv6 bind address", input: "http://[0:0:0:0:0:0:0:0]:18789" },
    { name: "an oversized value", input: `https://${"a".repeat(2050)}.example.com` },
  ])("refuses $name", ({ input }) => {
    expect(parsePublicUrl(input).ok).toBe(false);
  });
});

describe("readConfiguredPublicUrl", () => {
  it("reads gateway.publicUrl as an origin", () => {
    expect(readConfiguredPublicUrl(withPublicUrl("https://owner.example.com/"))).toBe("https://owner.example.com");
  });

  it("is undefined when the entry is absent", () => {
    expect(readConfiguredPublicUrl(() => ({}) as PlayerOneConfig)).toBeUndefined();
  });

  it("reads a hand-edited entry that is not an origin as no address, so it cannot break a boot", () => {
    expect(readConfiguredPublicUrl(withPublicUrl("not a url"))).toBeUndefined();
    expect(readConfiguredPublicUrl(withPublicUrl(["https://owner.example.com"]))).toBeUndefined();
    expect(readConfiguredPublicUrl(withPublicUrl("http://0.0.0.0"))).toBeUndefined();
  });

  it("is undefined when the config cannot be read", () => {
    expect(
      readConfiguredPublicUrl(() => {
        throw new Error("config is corrupt");
      }),
    ).toBeUndefined();
  });
});

describe("readEnvironmentPublicUrlName", () => {
  it("names the first variable that sets an address", () => {
    expect(readEnvironmentPublicUrlName({ PLAYER_ONE_PUBLIC_URL: "https://env.example.com" })).toBe(
      "PLAYER_ONE_PUBLIC_URL",
    );
    expect(
      readEnvironmentPublicUrlName({
        PLAYER_ONE_GATEWAY_PUBLIC_URL: "https://gw.example.com",
        PLAYER_ONE_PUBLIC_URL: "https://env.example.com",
      }),
    ).toBe("PLAYER_ONE_GATEWAY_PUBLIC_URL");
  });

  it("does not count the listen URL, which is where the process binds", () => {
    expect(readEnvironmentPublicUrlName({ PLAYER_ONE_GATEWAY_LISTEN_URL: "http://0.0.0.0:18789" })).toBeUndefined();
  });

  it("does not count a blank value", () => {
    expect(readEnvironmentPublicUrlName({ PLAYER_ONE_PUBLIC_URL: "  " })).toBeUndefined();
  });
});

describe("resolvePublicOrigin", () => {
  const configured = withPublicUrl("https://owner.example.com");

  it("prefers the environment", () => {
    expect(resolvePublicOrigin({ PLAYER_ONE_PUBLIC_URL: "https://env.example.com/base/" }, configured)).toBe(
      "https://env.example.com",
    );
  });

  it("reads a WebSocket environment value as the origin a browser sends", () => {
    expect(resolvePublicOrigin({ PLAYER_ONE_GATEWAY_PUBLIC_URL: "wss://gw.example.com/ws" }, configured)).toBe(
      "https://gw.example.com",
    );
  });

  it("skips an unusable environment value and falls back to the config", () => {
    expect(resolvePublicOrigin({ PLAYER_ONE_GATEWAY_PUBLIC_URL: "http://0.0.0.0:18789" }, configured)).toBe(
      "https://owner.example.com",
    );
    expect(resolvePublicOrigin({ PLAYER_ONE_PUBLIC_URL: "nonsense" }, configured)).toBe("https://owner.example.com");
  });

  it("uses the config when the environment sets nothing", () => {
    expect(resolvePublicOrigin({}, configured)).toBe("https://owner.example.com");
  });

  it("is undefined when neither gives an address", () => {
    expect(resolvePublicOrigin({}, () => ({}) as PlayerOneConfig)).toBeUndefined();
  });
});
