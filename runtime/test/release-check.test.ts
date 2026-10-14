import { describe, expect, it } from "vitest";
import { PI_PATCH_DRIVER_SCRIPT, PI_PATCH_MANIFEST } from "../scripts/apply-pi-coding-agent-patch.mjs";
import { listBundledPluginPackArtifacts } from "../scripts/lib/bundled-plugin-build-entries.mjs";
import { listPluginSdkDistArtifacts } from "../scripts/lib/plugin-sdk-entries.mjs";
import {
  collectAppcastSparkleVersionErrors,
  collectBundledExtensionManifestErrors,
  collectForbiddenPackPaths,
  collectMissingPackPaths,
  collectPackUnpackedSizeErrors,
} from "../scripts/release-check.ts";

function makeItem(shortVersion: string, sparkleVersion: string): string {
  return `<item><title>${shortVersion}</title><sparkle:shortVersionString>${shortVersion}</sparkle:shortVersionString><sparkle:version>${sparkleVersion}</sparkle:version></item>`;
}

function makePackResult(filename: string, unpackedSize: number) {
  return { filename, unpackedSize };
}

const requiredPluginSdkPackPaths = [...listPluginSdkDistArtifacts(), "dist/plugin-sdk/compat.js"];
const requiredBundledPluginPackPaths = listBundledPluginPackArtifacts();
// c54e41c7d made the pinned Pi runtime patch and its installers part of the
// shipped surface. The patch filename carries the Pi version, so it is read
// from the installer that owns it rather than copied here -- a Pi bump must not
// need a matching edit in this fixture.
// Every patch the postinstall driver applies, from the driver's own manifest.
// Hard-coding one of them is how the pi-ai patch stayed out of the tarball.
const requiredRuntimePatchPackPaths = [
  ...PI_PATCH_MANIFEST.map((entry) => entry.patchPath),
  PI_PATCH_DRIVER_SCRIPT,
  "scripts/patch-pi-ai-oauth-urls.mjs",
];

describe("collectAppcastSparkleVersionErrors", () => {
  it("accepts legacy 9-digit calver builds before lane-floor cutover", () => {
    const xml = `<rss><channel>${makeItem("2026.2.26", "202602260")}</channel></rss>`;

    expect(collectAppcastSparkleVersionErrors(xml)).toEqual([]);
  });

  it("requires lane-floor builds on and after lane-floor cutover", () => {
    const xml = `<rss><channel>${makeItem("2026.3.1", "202603010")}</channel></rss>`;

    expect(collectAppcastSparkleVersionErrors(xml)).toEqual([
      "appcast item '2026.3.1' has sparkle:version 202603010 below lane floor 2026030190.",
    ]);
  });

  it("accepts canonical stable lane builds on and after lane-floor cutover", () => {
    const xml = `<rss><channel>${makeItem("2026.3.1", "2026030190")}</channel></rss>`;

    expect(collectAppcastSparkleVersionErrors(xml)).toEqual([]);
  });
});

describe("collectBundledExtensionManifestErrors", () => {
  it("flags invalid bundled extension install metadata", () => {
    expect(
      collectBundledExtensionManifestErrors([
        {
          id: "broken",
          packageJson: {
            "player-one": {
              install: { npmSpec: "   " },
            },
          },
        },
      ]),
    ).toEqual(["bundled extension 'broken' manifest invalid | player-one.install.npmSpec must be a non-empty string"]);
  });

  it("flags invalid bundled extension minHostVersion metadata", () => {
    expect(
      collectBundledExtensionManifestErrors([
        {
          id: "broken",
          packageJson: {
            "player-one": {
              install: { npmSpec: "@1p-dev/broken", minHostVersion: "2026.3.14" },
            },
          },
        },
      ]),
    ).toEqual([
      "bundled extension 'broken' manifest invalid | player-one.install.minHostVersion must use a semver floor in the form \">=x.y.z\"",
    ]);
  });

  it("allows install metadata without npmSpec when only non-publish metadata is present", () => {
    expect(
      collectBundledExtensionManifestErrors([
        {
          id: "irc",
          packageJson: {
            "player-one": {
              install: { minHostVersion: ">=2026.3.14" },
            },
          },
        },
      ]),
    ).toEqual([]);
  });

  it("flags non-object install metadata instead of throwing", () => {
    expect(
      collectBundledExtensionManifestErrors([
        {
          id: "broken",
          packageJson: {
            "player-one": {
              install: 123,
            },
          },
        },
      ]),
    ).toEqual(["bundled extension 'broken' manifest invalid | player-one.install must be an object"]);
  });
});

describe("collectForbiddenPackPaths", () => {
  it("allows bundled plugin runtime deps under dist/extensions but still blocks other node_modules", () => {
    expect(
      collectForbiddenPackPaths([
        "dist/index.js",
        "dist/extensions/discord/node_modules/@buape/carbon/index.js",
        "extensions/tlon/node_modules/.bin/tlon",
        "node_modules/.bin/player-one",
      ]),
    ).toEqual(["extensions/tlon/node_modules/.bin/tlon", "node_modules/.bin/player-one"]);
  });
});

describe("collectMissingPackPaths", () => {
  it("requires the shipped channel catalog and optional bundled metadata", () => {
    const missing = collectMissingPackPaths([
      "dist/index.js",
      "dist/entry.js",
      "dist/plugin-sdk/compat.js",
      "dist/plugin-sdk/index.js",
      "dist/plugin-sdk/index.d.ts",
      "dist/plugin-sdk/root-alias.cjs",
      "dist/build-info.json",
    ]);

    expect(missing).toEqual(
      expect.arrayContaining([
        "dist/channel-catalog.json",
        "dist/extensions/matrix/helper-api.js",
        "dist/extensions/matrix/runtime-api.js",
        "dist/extensions/matrix/thread-bindings-runtime.js",
        "dist/extensions/matrix/1p.plugin.json",
        "dist/extensions/matrix/package.json",
        "dist/extensions/whatsapp/light-runtime-api.js",
        "dist/extensions/whatsapp/runtime-api.js",
        "dist/extensions/whatsapp/1p.plugin.json",
        "dist/extensions/whatsapp/package.json",
        ...requiredRuntimePatchPackPaths,
      ]),
    );
    // The dashboard is not a required pack path: nothing builds
    // `dist/control-ui`, it ships as its own bundle (the plugin's `ui-dist` on
    // bare metal, the `ui` image elsewhere), and while the pin stood it refused
    // every release (62fc6e3d7). Pinned so a re-add has to be deliberate.
    expect(missing).not.toContain("dist/control-ui/index.html");
  });

  it("requires the sandbox provisioning CLI", () => {
    // `/usr/local/bin/sandbox-agent` is provisioned from the copy this package
    // ships, and the boot-time reconcile has nothing to compare without it. The
    // plugin bundle used to carry it; when the plugin retired, the tarball
    // stopped carrying it and every bare-metal host kept whatever CLI it last
    // had -- mai kept an Aug-19 one for months (#669 follow-up).
    expect(
      collectMissingPackPaths([
        "dist/index.js",
        "dist/entry.js",
        ...requiredBundledPluginPackPaths,
        ...requiredPluginSdkPackPaths,
        ...requiredRuntimePatchPackPaths,
        "dist/plugin-sdk/root-alias.cjs",
        "dist/build-info.json",
        "dist/channel-catalog.json",
      ]),
    ).toEqual(["dist/sandbox-agent.sh"]);
  });

  it("accepts the shipped upgrade surface when optional bundled metadata is present", () => {
    expect(
      collectMissingPackPaths([
        "dist/index.js",
        "dist/entry.js",
        ...requiredBundledPluginPackPaths,
        ...requiredPluginSdkPackPaths,
        ...requiredRuntimePatchPackPaths,
        "dist/plugin-sdk/root-alias.cjs",
        "dist/build-info.json",
        "dist/channel-catalog.json",
        "dist/sandbox-agent.sh",
      ]),
    ).toEqual([]);
  });

  it("requires bundled plugin runtime sidecars that dynamic plugin boundaries resolve at runtime", () => {
    expect(requiredBundledPluginPackPaths).toEqual(
      expect.arrayContaining([
        "dist/extensions/matrix/helper-api.js",
        "dist/extensions/matrix/runtime-api.js",
        "dist/extensions/matrix/thread-bindings-runtime.js",
        "dist/extensions/whatsapp/light-runtime-api.js",
        "dist/extensions/whatsapp/runtime-api.js",
      ]),
    );
  });
});

describe("collectPackUnpackedSizeErrors", () => {
  it("accepts pack results within the unpacked size budget", () => {
    expect(collectPackUnpackedSizeErrors([makePackResult("player-one-2026.3.14.tgz", 120_354_302)])).toEqual([]);
  });

  it("flags oversized pack results that risk low-memory startup failures", () => {
    expect(collectPackUnpackedSizeErrors([makePackResult("player-one-2026.3.12.tgz", 224_002_564)])).toEqual([
      "player-one-2026.3.12.tgz unpackedSize 224002564 bytes (213.6 MiB) exceeds budget 199229440 bytes (190.0 MiB). Investigate duplicate channel shims, copied extension trees, or other accidental pack bloat before release.",
    ]);
  });

  it("fails closed when npm pack output omits unpackedSize for every result", () => {
    expect(
      collectPackUnpackedSizeErrors([
        { filename: "player-one-2026.3.14.tgz" },
        { filename: "player-one-extra.tgz", unpackedSize: Number.NaN },
      ]),
    ).toEqual(["npm pack --dry-run produced no unpackedSize data; pack size budget was not verified."]);
  });
});
