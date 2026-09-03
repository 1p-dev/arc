import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { withBundledPluginAllowlistCompat } from "./bundled-compat.js";
import { resolveBundledProviderCompatPluginIds } from "./providers.js";

/**
 * WHY easy-models needs no `plugins.allow` entry, pinned against the mechanism
 * that actually provides it.
 *
 * This replaces `ensure-easy-models-trust.test.ts`. That hook forced the id
 * into `plugins.allow` because the loader's compat filter dropped NON-bundled
 * plugins from provider-hook loading unless the allow-list named them (tenant
 * 1a2b3c4e, 2026-05-29). easy-models became a BUNDLED runtime extension in
 * chunk 11, and verify-33 confirmed live that the curated catalogues still
 * prune with no allow-list entry: on mai none of anthropic, zai, google,
 * moonshot or cloud-ollama is in `plugins.allow`, and all of them register and
 * prune (zai shows exactly its 5 curated ids while the shipped dist carries
 * eight, and `models.get zai/glm-4.6` is null).
 *
 * The hook was not merely redundant: its boot step cost 4,246 ms wall,
 * 5,778 ms cpu and +121.7 MB rss, and then logged
 * `no edit needed (extension-missing)`.
 *
 * So the fact worth holding is not "the hook works" but "the loader force-adds
 * bundled provider plugins", which is what these cases pin -- with easy-models'
 * own shipped manifest as the fixture, so a change to that manifest that would
 * drop it out of the selection fails here.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// Easy-authored: easy-models was created in this repository on 2026-05-29, so
// it carries the Easy spelling of the manifest pair.
const EASY_MODELS_MANIFEST = path.resolve(
  here,
  "..",
  "..",
  "extensions",
  "easy-models",
  "easy.plugin.json",
);

describe("the shipped easy-models manifest", () => {
  it("is a bundled extension that DECLARES providers, which is what the selection keys on", () => {
    // `resolveBundledProviderCompatPluginIds` filters on
    // `origin === "bundled" && providers.length > 0`. Living under
    // `runtime/extensions/` supplies the first; this manifest supplies the
    // second. Empty its `providers` array and the force-add stops covering it
    // -- silently, at render time only, which is exactly the 2026-05-29 shape.
    const manifest = JSON.parse(fs.readFileSync(EASY_MODELS_MANIFEST, "utf-8")) as {
      id: string;
      providers?: string[];
    };
    expect(manifest.id).toBe("easy-models");
    expect(Array.isArray(manifest.providers)).toBe(true);
    expect(manifest.providers!.length).toBeGreaterThan(0);
    expect(manifest.providers).toContain("easy-curated-anthropic");
  });
});

describe("withBundledPluginAllowlistCompat", () => {
  const config = (allow?: string[]) =>
    ({ plugins: allow === undefined ? {} : { allow } }) as never;

  it("force-adds a bundled provider plugin the operator never listed", () => {
    const next = withBundledPluginAllowlistCompat({
      config: config(["team-orchestration"]),
      pluginIds: ["easy-models"],
    });
    expect(next?.plugins?.allow).toEqual(["team-orchestration", "easy-models"]);
  });

  it("preserves the operator's own entries and their order", () => {
    const next = withBundledPluginAllowlistCompat({
      config: config(["alpha", "beta"]),
      pluginIds: ["easy-models"],
    });
    expect(next?.plugins?.allow?.slice(0, 2)).toEqual(["alpha", "beta"]);
  });

  it("is idempotent when the id is already listed -- and returns the SAME object", () => {
    // mai's `plugins.allow` still names easy-models as leftover fixture state.
    // That must stay a no-op, not a rewrite: the identity check is what proves
    // no config object is rebuilt for nothing on every provider-hook load.
    const input = config(["easy-models"]);
    const next = withBundledPluginAllowlistCompat({ config: input, pluginIds: ["easy-models"] });
    expect(next).toBe(input);
  });

  it("does nothing when there is no allow-list to filter by", () => {
    // An absent or empty allow-list means the loader is not filtering at all,
    // so there is nothing to compensate for. Returning the input unchanged is
    // the correct answer, and the reason the hook's absence is safe on a fresh
    // install as well as on a configured one.
    for (const allow of [undefined, []]) {
      const input = config(allow);
      expect(withBundledPluginAllowlistCompat({ config: input, pluginIds: ["easy-models"] })).toBe(
        input,
      );
    }
  });
});

describe("resolveBundledProviderCompatPluginIds", () => {
  it("selects easy-models from the real registry, with no config entry for it", () => {
    const ids = resolveBundledProviderCompatPluginIds({ config: { plugins: {} } as never });
    expect(ids).toContain("easy-models");
  });

  it("CONTROL: a bundled extension that declares NO providers is not force-allowed", () => {
    // Without this the case above proves only that the list is non-empty. The
    // email channel is bundled exactly as easy-models is and declares channels
    // rather than providers, so it must NOT appear -- which is what shows the
    // filter is the `providers.length > 0` half and not merely "bundled".
    const ids = resolveBundledProviderCompatPluginIds({ config: { plugins: {} } as never });
    expect(ids).not.toContain("email");
    expect(ids.length).toBeGreaterThan(0);
  });

  it("is filtered by onlyPluginIds when the caller passes one", () => {
    expect(
      resolveBundledProviderCompatPluginIds({
        config: { plugins: {} } as never,
        onlyPluginIds: ["easy-models"],
      }),
    ).toEqual(["easy-models"]);
    expect(
      resolveBundledProviderCompatPluginIds({
        config: { plugins: {} } as never,
        onlyPluginIds: ["no-such-plugin"],
      }),
    ).toEqual([]);
  });
});
