/**
 * Unit tests — runtime capabilities.
 *
 * Reads process.env AND config, so tests frob the env and stub the config read.
 * No DB, no runtime.
 *
 * The config stub is not decoration: webhook availability needs a public URL
 * AND `hooks.enabled`, because a URL alone left the Webhooks page advertising
 * live ingress over endpoints that could never answer (ticket 2408). Without
 * the stub these cases read the DEVELOPER'S OWN config, so they passed or
 * failed on whether that machine happened to have inbound hooks on.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const configState = vi.hoisted(() => ({ hooksEnabled: true, publicUrl: undefined as string | undefined }));

// Aimed at the module capabilities.ts actually imports. It used to name the
// `config-runtime` seam, which the runtime module no longer goes through: left
// as it was, this double would be inert and every case below would read the
// developer's own config again -- the exact failure the header describes.
vi.mock("../../runtime/src/config/io.js", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadConfig: () => ({
    hooks: { enabled: configState.hooksEnabled },
    ...(configState.publicUrl === undefined ? {} : { gateway: { publicUrl: configState.publicUrl } }),
  }),
}));
import {
  getRuntimeCapabilities,
  getPublicBaseUrl,
  listFeatureStatuses,
} from "../../runtime/src/flowdown/runtime/capabilities.js";

const ENV_KEY = "PLAYER_ONE_PUBLIC_URL";

describe("runtime capabilities", () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (prev === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prev;
    configState.publicUrl = undefined;
  });

  describe("getPublicBaseUrl", () => {
    it("returns null when unset", () => {
      expect(getPublicBaseUrl()).toBeNull();
    });

    it("returns null when empty string", () => {
      process.env[ENV_KEY] = "";
      expect(getPublicBaseUrl()).toBeNull();
    });

    it("returns null when only whitespace", () => {
      process.env[ENV_KEY] = "   ";
      expect(getPublicBaseUrl()).toBeNull();
    });

    it("returns the trimmed value when set", () => {
      process.env[ENV_KEY] = "  https://example.com  ";
      expect(getPublicBaseUrl()).toBe("https://example.com");
    });

    it("strips trailing slashes so callers can append paths cleanly", () => {
      process.env[ENV_KEY] = "https://example.com/";
      expect(getPublicBaseUrl()).toBe("https://example.com");
    });

    it("strips multiple trailing slashes", () => {
      process.env[ENV_KEY] = "https://example.com///";
      expect(getPublicBaseUrl()).toBe("https://example.com");
    });

    // A warm gateway from the platform's pool boots with no address and is
    // given one in the config when it is handed to its owner.
    it("falls back to gateway.publicUrl when the environment sets no address", () => {
      configState.publicUrl = "https://owner.example.com";
      expect(getPublicBaseUrl()).toBe("https://owner.example.com");
    });

    it("keeps the environment ahead of gateway.publicUrl", () => {
      process.env[ENV_KEY] = "https://env.example.com";
      configState.publicUrl = "https://owner.example.com";
      expect(getPublicBaseUrl()).toBe("https://env.example.com");
    });

    it("reads an unusable gateway.publicUrl as no address", () => {
      configState.publicUrl = "http://0.0.0.0:18789";
      expect(getPublicBaseUrl()).toBeNull();
      configState.publicUrl = "javascript:alert(1)";
      expect(getPublicBaseUrl()).toBeNull();
    });
  });

  describe("getRuntimeCapabilities", () => {
    it("reports webhooks unavailable with a remediation reason when env unset", () => {
      const caps = getRuntimeCapabilities();
      expect(caps.webhooks.available).toBe(false);
      expect(caps.webhooks.reason).toMatch(/PLAYER_ONE_PUBLIC_URL/);
      // The remediation names the setting itself; it points at no internal doc.
      expect(caps.webhooks.reason).toMatch(/externally-reachable base URL/);
      expect(caps.webhooks.reason).not.toMatch(/dev-skills\//);
    });

    it("reports webhooks available with no reason when env set", () => {
      process.env[ENV_KEY] = "https://host.example.com";
      const caps = getRuntimeCapabilities();
      expect(caps.webhooks.available).toBe(true);
      expect(caps.webhooks.reason).toBeUndefined();
    });

    it("reports webhooks unavailable when inbound hooks are switched off", () => {
      // A public URL alone is not enough (ticket 2408).
      process.env[ENV_KEY] = "https://host.example.com";
      configState.hooksEnabled = false;
      const caps = getRuntimeCapabilities();
      expect(caps.webhooks.available).toBe(false);
      expect(caps.webhooks.reason).toMatch(/hooks\.enabled is false/);
      configState.hooksEnabled = true;
    });

    it("reports webhooks available when only gateway.publicUrl gives the address", () => {
      configState.publicUrl = "https://owner.example.com";
      expect(getRuntimeCapabilities().webhooks.available).toBe(true);
    });

    it("re-reads env on every call (no caching)", () => {
      expect(getRuntimeCapabilities().webhooks.available).toBe(false);
      process.env[ENV_KEY] = "https://example.com";
      expect(getRuntimeCapabilities().webhooks.available).toBe(true);
      delete process.env[ENV_KEY];
      expect(getRuntimeCapabilities().webhooks.available).toBe(false);
    });
  });

  describe("listFeatureStatuses", () => {
    it("yields every feature with its name + status", () => {
      const list = listFeatureStatuses();
      expect(list.find((e) => e.name === "webhooks")).toBeDefined();
      expect(list.find((e) => e.name === "webhooks")?.status.available).toBe(false);
    });

    it("accepts a pre-computed snapshot to avoid double-reading env", () => {
      const snap = getRuntimeCapabilities();
      const list = listFeatureStatuses(snap);
      expect(list.length).toBe(Object.keys(snap).length);
      expect(list[0]?.status).toBe(snap[list[0]!.name]);
    });
  });
});
