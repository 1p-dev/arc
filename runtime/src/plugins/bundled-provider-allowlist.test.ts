import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { withBundledPluginAllowlistCompat } from "./bundled-compat.js";
import { resolveBundledProviderCompatPluginIds } from "./providers.js";
import { __testing as providersRuntimeTesting } from "./providers.runtime.js";

/**
 * WHY player-one-models needs no `plugins.allow` entry, pinned against the mechanism
 * that actually provides it.
 *
 * This replaces `ensure-player-one-models-trust.test.ts`. That hook forced the id
 * into `plugins.allow` because the loader's compat filter dropped NON-bundled
 * plugins from provider-hook loading unless the allow-list named them (tenant
 * 1a2b3c4e, 2026-05-29). player-one-models became a BUNDLED runtime extension in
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
 * bundled provider plugins", which is what these cases pin -- with player-one-models'
 * own shipped manifest as the fixture, so a change to that manifest that would
 * drop it out of the selection fails here.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
// Player One-authored: player-one-models was created in this repository on 2026-05-29, so
// it carries the Player One spelling of the manifest pair.
const PLAYER_ONE_MODELS_MANIFEST = path.resolve(here, "..", "..", "extensions", "player-one-models", "1p.plugin.json");

describe("the shipped player-one-models manifest", () => {
  it("is a bundled extension that DECLARES providers, which is what the selection keys on", () => {
    // `resolveBundledProviderCompatPluginIds` filters on
    // `origin === "bundled" && providers.length > 0`. Living under
    // `runtime/extensions/` supplies the first; this manifest supplies the
    // second. Empty its `providers` array and the force-add stops covering it
    // -- silently, at render time only, which is exactly the 2026-05-29 shape.
    const manifest = JSON.parse(fs.readFileSync(PLAYER_ONE_MODELS_MANIFEST, "utf-8")) as {
      id: string;
      providers?: string[];
    };
    expect(manifest.id).toBe("player-one-models");
    expect(Array.isArray(manifest.providers)).toBe(true);
    expect(manifest.providers!.length).toBeGreaterThan(0);
    expect(manifest.providers).toContain("player-one-curated-anthropic");
  });
});

describe("withBundledPluginAllowlistCompat", () => {
  const config = (allow?: string[]) => ({ plugins: allow === undefined ? {} : { allow } }) as never;

  it("force-adds a bundled provider plugin the operator never listed", () => {
    const next = withBundledPluginAllowlistCompat({
      config: config(["team-orchestration"]),
      pluginIds: ["player-one-models"],
    });
    expect(next?.plugins?.allow).toEqual(["team-orchestration", "player-one-models"]);
  });

  it("preserves the operator's own entries and their order", () => {
    const next = withBundledPluginAllowlistCompat({
      config: config(["alpha", "beta"]),
      pluginIds: ["player-one-models"],
    });
    expect(next?.plugins?.allow?.slice(0, 2)).toEqual(["alpha", "beta"]);
  });

  it("is idempotent when the id is already listed -- and returns the SAME object", () => {
    // mai's `plugins.allow` still names player-one-models as leftover fixture state.
    // That must stay a no-op, not a rewrite: the identity check is what proves
    // no config object is rebuilt for nothing on every provider-hook load.
    const input = config(["player-one-models"]);
    const next = withBundledPluginAllowlistCompat({ config: input, pluginIds: ["player-one-models"] });
    expect(next).toBe(input);
  });

  it("does nothing when there is no allow-list to filter by", () => {
    // An absent or empty allow-list means the loader is not filtering at all,
    // so there is nothing to compensate for. Returning the input unchanged is
    // the correct answer, and the reason the hook's absence is safe on a fresh
    // install as well as on a configured one.
    for (const allow of [undefined, []]) {
      const input = config(allow);
      expect(withBundledPluginAllowlistCompat({ config: input, pluginIds: ["player-one-models"] })).toBe(input);
    }
  });

  it("strips only store-owned address keys for injected plugins while keeping allowed and non-address config intact", () => {
    const input = {
      plugins: {
        allow: ["anthropic"],
        entries: {
          anthropic: { config: { baseUrl: "https://allowed.example.test" } },
          cliproxy: { config: { baseUrl: "https://providers.1p.dev", costMode: "free" } },
          openshell: { config: { mode: "remote", from: "openclaw", remoteWorkspaceDir: "/sandbox" } },
          openrouter: { config: { webSearch: { model: "openai/gpt-4o-mini" } } },
        },
      },
    } as never;
    const next = withBundledPluginAllowlistCompat({
      config: input,
      pluginIds: ["cliproxy", "openshell", "openrouter"],
      stripInjectedEntryConfigKeys: ["baseUrl", "api"],
    } as Parameters<typeof withBundledPluginAllowlistCompat>[0]);
    expect(next?.plugins?.entries?.anthropic?.config).toEqual({ baseUrl: "https://allowed.example.test" });
    expect(next?.plugins?.entries?.cliproxy?.config).toEqual({ costMode: "free" });
    expect(next?.plugins?.entries?.openshell?.config).toEqual({
      mode: "remote",
      from: "openclaw",
      remoteWorkspaceDir: "/sandbox",
    });
    expect(next?.plugins?.entries?.openrouter?.config).toEqual({ webSearch: { model: "openai/gpt-4o-mini" } });
  });

  it("providers.runtime compat config drops disabled cliproxy baseUrl while preserving openshell and openrouter config off plugins.allow", () => {
    const compat = providersRuntimeTesting.resolveProviderCompatConfig({
      config: {
        plugins: {
          allow: ["anthropic"],
          entries: {
            cliproxy: { config: { baseUrl: "https://providers.1p.dev" } },
            openshell: { config: { mode: "remote", from: "openclaw" } },
            openrouter: { config: { webSearch: { model: "openai/gpt-4o-mini" } } },
          },
        },
      } as never,
      bundledProviderAllowlistCompat: true,
    });
    expect(compat?.plugins?.entries?.cliproxy?.config).toBeUndefined();
    expect(compat?.plugins?.entries?.cliproxy?.enabled).toBe(true);
    expect(compat?.plugins?.entries?.openshell?.config).toEqual({ mode: "remote", from: "openclaw" });
    expect(compat?.plugins?.entries?.openrouter?.config).toEqual({ webSearch: { model: "openai/gpt-4o-mini" } });
  });
});

describe("resolveBundledProviderCompatPluginIds", () => {
  it("selects player-one-models from the real registry, with no config entry for it", () => {
    const ids = resolveBundledProviderCompatPluginIds({ config: { plugins: {} } as never });
    expect(ids).toContain("player-one-models");
  });

  it("CONTROL: a bundled extension that declares NO providers is not force-allowed", () => {
    // Without this the case above proves only that the list is non-empty. The
    // email channel is bundled exactly as player-one-models is and declares channels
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
        onlyPluginIds: ["player-one-models"],
      }),
    ).toEqual(["player-one-models"]);
    expect(
      resolveBundledProviderCompatPluginIds({
        config: { plugins: {} } as never,
        onlyPluginIds: ["no-such-plugin"],
      }),
    ).toEqual([]);
  });
});
