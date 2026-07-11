/**
 * Unit tests — runtime capabilities.
 *
 * The module is a pure read of process.env, so tests just frob the env
 * around each call and assert the structured output. No DB, no gateway.
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  getRuntimeCapabilities,
  getPublicBaseUrl,
  listFeatureStatuses,
} from "../../plugin/src/runtime/capabilities.js";

const ENV_KEY = "OPENCLAW_PUBLIC_URL";

describe("runtime capabilities", () => {
  let prev: string | undefined;
  beforeEach(() => {
    prev = process.env[ENV_KEY];
    delete process.env[ENV_KEY];
  });
  afterEach(() => {
    if (prev === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = prev;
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
  });

  describe("getRuntimeCapabilities", () => {
    it("reports webhooks unavailable with a remediation reason when env unset", () => {
      const caps = getRuntimeCapabilities();
      expect(caps.webhooks.available).toBe(false);
      expect(caps.webhooks.reason).toMatch(/OPENCLAW_PUBLIC_URL/);
      // Remediation doc moved from OPERATIONS.md into the dev-skills tree.
      expect(caps.webhooks.reason).toMatch(/dev-skills\/operations\/SKILL\.md/);
    });

    it("reports webhooks available with no reason when env set", () => {
      process.env[ENV_KEY] = "https://host.example.com";
      const caps = getRuntimeCapabilities();
      expect(caps.webhooks.available).toBe(true);
      expect(caps.webhooks.reason).toBeUndefined();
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
