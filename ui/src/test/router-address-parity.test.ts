import { describe, expect, it } from "vitest";
import { isSameRouterAddress, normalizeRouterRootUrl } from "@/lib/routerAddress";

describe("routerAddress normalisation parity with server normalizeRouterUpstreamRootUrl (T-1212 PR 2)", () => {
  it("normalizes equivalent CLIProxyAPI URLs identically", () => {
    expect(normalizeRouterRootUrl("https://ROUTER.EXAMPLE.COM:443/v1/")).toBe("https://router.example.com");
    expect(normalizeRouterRootUrl("https://router.example.com/cpa/openai/v1/")).toBe("https://router.example.com/cpa");
    expect(normalizeRouterRootUrl("http://127.0.0.1:80/v1")).toBe("http://127.0.0.1");

    expect(isSameRouterAddress("https://router.example.com/v1", "https://ROUTER.EXAMPLE.COM:443/openai/v1/")).toBe(true);
    expect(isSameRouterAddress("http://127.0.0.1:8317", "http://127.0.0.1:8317/v1/")).toBe(true);
    expect(isSameRouterAddress("https://router.example.com/cpa/v1", "https://router.example.com/cpa/v1/messages")).toBe(
      true,
    );
  });

  it("fails closed for distinct hosts, ports, schemes, path case, localhost vs 127.0.0.1, query/fragment, userinfo, and masked addresses", () => {
    expect(isSameRouterAddress("https://a.example.com", "https://b.example.com")).toBe(false);
    expect(isSameRouterAddress("http://127.0.0.1:8317", "http://127.0.0.1:8318")).toBe(false);
    expect(isSameRouterAddress("http://router.example.com", "https://router.example.com")).toBe(false);
    expect(isSameRouterAddress("http://localhost:8317", "http://127.0.0.1:8317")).toBe(false);
    expect(isSameRouterAddress("https://router.example.com/Team/v1", "https://router.example.com/team/v1")).toBe(false);
    expect(isSameRouterAddress("https://router.example.com/v1", "https://router.example.com/v1?x=1")).toBe(false);
    expect(isSameRouterAddress("https://router.example.com/v1", "https://router.example.com/v1#frag")).toBe(false);
    expect(isSameRouterAddress("https://user:pw@router.example.com", "https://router.example.com")).toBe(false);
    expect(isSameRouterAddress("https://router.example.com/***/v1", "https://router.example.com/***/v1")).toBe(false);
    expect(isSameRouterAddress(undefined, "https://router.example.com")).toBe(false);
  });
});
