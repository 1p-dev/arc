import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { SIDEKICK_EXTENSION_ORIGINS } from "@/lib/sidekick-frame";

/**
 * One fact, three copies, and they must not drift.
 *
 * Which browser extensions may frame a Sidekick presentation is decided in three
 * places, and each does a different half of the job:
 *
 *   - runtime/src/gateway/sidekick-extension-origins.ts OWNS the list, and the
 *     gateway puts it in `frame-ancestors` when it serves the UI itself.
 *   - ui/nginx/default.conf does the same on k8s tenants, where nginx in the
 *     UI pod is what answers (pinned by
 *     platform-tests/unit/ui-image-framing-headers.test.ts, along with the CI
 *     smoke script that asserts the live headers).
 *   - ui/src/lib/sidekick-frame.ts is the page's own check: `frame-ancestors`
 *     says who may frame the page, this says whose postMessage the page acts
 *     on. It is pinned HERE, in the package that holds the copy, so the
 *     failure lands in the suite of whoever changes it.
 *
 * Drift between the CSP and the page's pin is not a cosmetic mismatch. Move
 * the list on the runtime side alone and the CSP starts admitting a new
 * extension while the page keeps trusting only the old one, so the new build's
 * sign-in handshake silently does nothing. Move it here alone and the page
 * trusts an origin no CSP lets frame it. Either way the panel fails to sign in
 * and nothing says why.
 *
 * A direct import would be better than a pin, and it is not available: `ui` is
 * its own package with its own bundle, so reaching the runtime's module means
 * a vite alias, a vitest alias, a tsconfig path AND a COPY into the UI build
 * context. Dockerfile.ui carries the scars of exactly that -- the v0.3.169 tag
 * build failed with TS2307 on a file that resolved fine in a checkout -- and
 * it would put a `runtime/src/gateway/` module in the browser bundle. Reading
 * the owner's source is what AGENTS.md prescribes when importing is not
 * available ("One owner per fact"), and it costs the bundle nothing.
 */

const OWNER = "runtime/src/infra/sidekick-extension-ids.ts";

/**
 * The owner's source file. Found by walking up from the working directory
 * rather than from `import.meta.url`: under vitest the module URL is vite's
 * `/@fs/...` scheme, and resolving a sibling package against it yields a path
 * that does not exist.
 */
function ownerPath(): string {
  let dir = process.cwd();
  for (let up = 0; up < 5; up += 1) {
    const candidate = path.join(dir, OWNER);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      break;
    }
    dir = parent;
  }
  throw new Error(`could not find ${OWNER} above ${process.cwd()}`);
}

/** The ids the owner declares, as origins, read from its source. */
function ownersOrigins(): string[] {
  const source = readFileSync(ownerPath(), "utf8");
  const declaration = /export const SIDEKICK_EXTENSION_IDS[^=]*=\s*\[([^\]]*)\]/u.exec(source);
  if (!declaration) {
    throw new Error(`${OWNER} no longer declares SIDEKICK_EXTENSION_IDS as an array literal`);
  }
  const ids = [...declaration[1].matchAll(/"([^"]*)"|'([^']*)'/gu)].map((m) => m[1] ?? m[2]);
  return ids.map((id) => `chrome-extension://${id}`);
}

describe("the Sidekick extension origins the page trusts", () => {
  it("are the ones the gateway puts in frame-ancestors", () => {
    expect(SIDEKICK_EXTENSION_ORIGINS).toEqual(ownersOrigins());
  });

  it("are a non-empty list of extension origins with no path or trailing slash", () => {
    // An origin, not a URL: `chrome-extension://<id>/anything` is a different
    // string and would never equal a real `event.origin`, so a value with a
    // path would quietly stop matching and the panel would stop signing in.
    expect(SIDEKICK_EXTENSION_ORIGINS.length).toBeGreaterThan(0);
    for (const origin of SIDEKICK_EXTENSION_ORIGINS) {
      expect(origin).toMatch(/^[a-z-]+:\/\/[a-z0-9.-]+$/u);
    }
  });
});
