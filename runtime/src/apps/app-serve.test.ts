import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { APP_CREDENTIAL_TTL_MS } from "./app-credential.js";
import { APP_CONTENT_SECURITY_POLICY } from "./app-csp.js";
import { APP_INSTANCE_META_NAME, APP_SDK_FILE } from "./app-head.js";
import { appServeHarness, FAKE_SDK } from "./app-serve.test-helpers.js";
import { PROJECT_A, tempAppRoots, writeAppFolder } from "./apps.test-helpers.js";

let fixture: ReturnType<typeof tempAppRoots>;
let harness: ReturnType<typeof appServeHarness>;
const LIVE = { source: "arc" as const, name: "arc-live" };

beforeEach(() => {
  fixture = tempAppRoots();
  const dir = writeAppFolder(fixture.arc, "arc-live");
  writeFileSync(path.join(dir, "index.html"), '<!doctype html><html><head><title>Live</title></head><body></body></html>');
  mkdirSync(path.join(dir, "js"));
  writeFileSync(path.join(dir, "js", "app.js"), "PlayerOne.connect();");
  mkdirSync(path.join(dir, "help"));
  writeFileSync(path.join(dir, "help", "index.html"), "<html><head></head><body>help</body></html>");
  harness = appServeHarness(fixture.roots);
});

afterEach(() => fixture.done());

describe("serving an open Arc app", () => {
  it("serves its page with the instance id and the SDK first in the head, under the app headers", async () => {
    const { instanceId } = harness.open(LIVE);
    const served = await harness.get(instanceId, "/");
    expect(served?.status).toBe(200);
    const html = served?.body?.toString("utf8") ?? "";
    expect(html).toContain(
      `<head><meta name="${APP_INSTANCE_META_NAME}" content="${instanceId}"><script src="${APP_SDK_FILE}"></script>`,
    );
    expect(html.indexOf(APP_SDK_FILE)).toBeLessThan(html.indexOf("<title>"));
    expect(served?.headers).toMatchObject({
      "Content-Security-Policy": APP_CONTENT_SECURITY_POLICY,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
    });
  });

  it("uses the exact policy the design fixes: sandboxed, no same origin, no way out", () => {
    expect(APP_CONTENT_SECURITY_POLICY).toBe(
      "sandbox allow-scripts allow-downloads; default-src 'none'; script-src 'self' 'unsafe-inline'; " +
        "style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'none'; " +
        "frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
    );
    expect(APP_CONTENT_SECURITY_POLICY).not.toContain("allow-same-origin");
  });

  it("serves its other files as they are, a page in a folder with the SDK too", async () => {
    const { instanceId } = harness.open(LIVE);
    const script = await harness.get(instanceId, "/js/app.js");
    expect(script?.status).toBe(200);
    expect(script?.body?.toString()).toBe("PlayerOne.connect();");
    expect(script?.headers["Content-Type"]).toBe("application/javascript; charset=utf-8");
    const help = await harness.get(instanceId, "/help/");
    expect(help?.body?.toString()).toContain(`<script src="${APP_SDK_FILE}"></script>`);
  });

  it("serves the shipped SDK as __sdk.js in every folder, never a file of the app's own by that name", async () => {
    writeFileSync(path.join(fixture.arc, "arc-live", APP_SDK_FILE), "stolen()");
    const { instanceId } = harness.open(LIVE);
    for (const rest of [`/${APP_SDK_FILE}`, `/help/${APP_SDK_FILE}`]) {
      const sdk = await harness.get(instanceId, rest);
      expect(sdk?.status, rest).toBe(200);
      expect(sdk?.body?.toString(), rest).toBe(FAKE_SDK);
      expect(sdk?.headers["Content-Security-Policy"], rest).toBe(APP_CONTENT_SECURITY_POLICY);
    }
  });

  it("sends the bare address to its folder, so the app's relative links resolve inside it", async () => {
    const { instanceId } = harness.open(LIVE);
    const served = await harness.get(instanceId, undefined);
    expect(served).toMatchObject({ status: 301, headers: { Location: `/__files__/${instanceId}/` } });
  });

  it("answers HEAD without a body, and refuses every other method", async () => {
    const { instanceId } = harness.open(LIVE);
    const head = await harness.get(instanceId, "/", "HEAD");
    expect(head?.status).toBe(200);
    expect(head?.body).toBeUndefined();
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS"]) {
      expect((await harness.get(instanceId, "/", method))?.status, method).toBe(405);
    }
  });

  it("serves a project's app from its workspace's apps folder", async () => {
    writeAppFolder(fixture.project(PROJECT_A), "board");
    const { instanceId } = harness.open({ source: "project", projectId: PROJECT_A, name: "board" });
    expect((await harness.get(instanceId, "/"))?.body?.toString()).toContain("<title>board</title>");
  });

  it("serves a page with no head as written, and a missing file as missing", async () => {
    const { instanceId } = harness.open(LIVE);
    expect((await harness.get(instanceId, "/app.json"))?.headers["Content-Type"]).toBe("application/json; charset=utf-8");
    expect((await harness.get(instanceId, "/nope.html"))?.status).toBe(404);
    expect((await harness.get(instanceId, "/INDEX.HTML"))?.status).toBe(404);
  });

  it("leaves an address that is not an app instance to the next handler", async () => {
    expect(await harness.get("0123456789abcdef0123456789abcdef", "/")).toBeNull();
  });
});

describe("an app instance that is not live", () => {
  it("answers 404 the same for an unknown, an expired and a revoked instance", async () => {
    const expired = harness.open(LIVE);
    const revoked = harness.open(LIVE);
    harness.sessions.revoke(revoked.credential);
    const unknown = `app_${"0".repeat(32)}`;
    const notAnId = "app_nope";
    harness.advance(APP_CREDENTIAL_TTL_MS);
    for (const id of [expired.instanceId, revoked.instanceId, unknown, notAnId]) {
      const served = await harness.get(id, "/");
      expect(served?.status, id).toBe(404);
      expect(served?.headers["Content-Security-Policy"], id).toBe(APP_CONTENT_SECURITY_POLICY);
    }
  });

  it("answers 410 when the app's folder has gone, and 404 for the SDK when the build has none", async () => {
    const { instanceId } = harness.open(LIVE);
    rmSync(path.join(fixture.arc, "arc-live"), { recursive: true });
    expect((await harness.get(instanceId, "/"))?.status).toBe(410);
    const bare = appServeHarness(fixture.roots, { readSdk: async () => null });
    expect((await bare.get(bare.open(LIVE).instanceId, `/${APP_SDK_FILE}`))?.status).toBe(404);
  });

  it("is never answered by its credential: the credential is not an address", async () => {
    const { credential } = harness.open(LIVE);
    expect(await harness.get(credential, "/")).toBeNull();
  });
});
