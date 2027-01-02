import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { GatewayClient } from "./client";

// `signedUrl` mints the link the browser puts a workspace file in a tag or a tab
// with. The runtime serves a PowerPoint deck's converted PDF only to a link whose
// signature covers `preview=pdf`, and the deck itself only to a link without it
// (runtime/src/workspaces/signed-file-link.ts), so the preview must be signed in
// and a plain link must be signed exactly as before.

const DEVICE_TOKEN = "device-token-for-signed-url-tests"; // secret-scan-ok: test fixture

vi.mock("./device-identity", () => ({
  loadOrCreateDeviceIdentity: vi.fn(async () => ({ deviceId: "dev-1", publicKey: "pub", privateKey: "priv" })),
  signDevicePayload: vi.fn(async () => "sig"),
  buildDeviceAuthPayload: vi.fn(() => "payload"),
  loadDeviceToken: vi.fn(() => DEVICE_TOKEN),
  saveDeviceTokenStore: vi.fn(),
  clearDeviceTokenStore: vi.fn(),
  clearAllDeviceTokens: vi.fn(),
  clearDeviceIdentity: vi.fn(),
  storedDeviceId: vi.fn(() => "dev-1"),
}));

async function sign(query: Record<string, string>): Promise<URL> {
  const client = new GatewayClient();
  // The identity the client holds once connected.
  (client as unknown as { deviceIdentity: { deviceId: string } }).deviceIdentity = { deviceId: "dev-1" };
  const url = new URL("https://ai.example.org/__jobs__/workspace-file");
  for (const [name, value] of Object.entries(query)) url.searchParams.set(name, value);
  return new URL(await client.signedUrl(url.toString()));
}

function hmac(message: string): string {
  return createHmac("sha256", DEVICE_TOKEN).update(message).digest("hex");
}

describe("gateway.signedUrl", () => {
  it("signs a PowerPoint preview link with its preview grant", async () => {
    const signed = await sign({ workspaceId: "ws-1", path: "decks/board.pptx", preview: "pdf" });
    const expires = signed.searchParams.get("expires");
    expect(signed.searchParams.get("deviceId")).toBe("dev-1");
    expect(signed.searchParams.get("sig")).toBe(hmac(`preview=pdf:${expires}:ws-1:decks/board.pptx`));
  });

  it("signs a plain link as it always has", async () => {
    const signed = await sign({ workspaceId: "ws-1", path: "decks/board.pptx", download: "1" });
    const expires = signed.searchParams.get("expires");
    expect(signed.searchParams.get("sig")).toBe(hmac(`${expires}:ws-1:decks/board.pptx`));
  });
});
