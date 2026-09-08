import { describe, expect, it } from "vitest";
import {
  collectReleasePackageMetadataErrors,
  collectReleaseTagErrors,
  parseReleaseTagVersion,
  parseReleaseVersion,
  type PackageJson,
  utcCalendarDayDistance,
} from "../scripts/easy-npm-release-check.ts";

describe("parseReleaseVersion", () => {
  it("parses stable CalVer releases", () => {
    expect(parseReleaseVersion("2026.3.10")).toMatchObject({
      version: "2026.3.10",
      baseVersion: "2026.3.10",
      channel: "stable",
      year: 2026,
      month: 3,
      day: 10,
    });
  });

  it("parses beta CalVer releases", () => {
    expect(parseReleaseVersion("2026.3.10-beta.2")).toMatchObject({
      version: "2026.3.10-beta.2",
      baseVersion: "2026.3.10",
      channel: "beta",
      year: 2026,
      month: 3,
      day: 10,
      betaNumber: 2,
    });
  });

  it("parses stable correction releases", () => {
    expect(parseReleaseVersion("2026.3.10-1")).toMatchObject({
      version: "2026.3.10-1",
      baseVersion: "2026.3.10",
      channel: "stable",
      year: 2026,
      month: 3,
      day: 10,
      correctionNumber: 1,
    });
  });

  it("rejects legacy and malformed release formats", () => {
    expect(parseReleaseVersion("2026.03.09")).toBeNull();
    expect(parseReleaseVersion("v2026.3.10")).toBeNull();
    expect(parseReleaseVersion("2026.2.30")).toBeNull();
    expect(parseReleaseVersion("2026.3.10-0")).toBeNull();
    expect(parseReleaseVersion("2.0.0-beta2")).toBeNull();
  });
});

describe("parseReleaseTagVersion", () => {
  it("accepts correction release tags", () => {
    expect(parseReleaseTagVersion("2026.3.10-2")).toMatchObject({
      version: "2026.3.10-2",
      packageVersion: "2026.3.10-2",
      baseVersion: "2026.3.10",
      channel: "stable",
      correctionNumber: 2,
    });
  });

  it("rejects beta correction tags and malformed correction tags", () => {
    expect(parseReleaseTagVersion("2026.3.10-beta.1-1")).toBeNull();
    expect(parseReleaseTagVersion("2026.3.10-0")).toBeNull();
  });
});

describe("utcCalendarDayDistance", () => {
  it("compares UTC calendar days rather than wall-clock hours", () => {
    const left = new Date("2026-03-09T23:59:59Z");
    const right = new Date("2026-03-11T00:00:01Z");
    expect(utcCalendarDayDistance(left, right)).toBe(2);
  });
});

describe("collectReleaseTagErrors", () => {
  it("accepts versions within the two-day CalVer window", () => {
    expect(
      collectReleaseTagErrors({
        packageVersion: "2026.3.10",
        releaseTag: "v2026.3.10",
        now: new Date("2026-03-11T12:00:00Z"),
      }),
    ).toEqual([]);
  });

  it("rejects versions outside the two-day CalVer window", () => {
    expect(
      collectReleaseTagErrors({
        packageVersion: "2026.3.10",
        releaseTag: "v2026.3.10",
        now: new Date("2026-03-13T00:00:00Z"),
      }),
    ).toContainEqual(expect.stringContaining("must be within 2 days"));
  });

  it("accepts fallback correction tags for stable package versions", () => {
    expect(
      collectReleaseTagErrors({
        packageVersion: "2026.3.10",
        releaseTag: "v2026.3.10-1",
        now: new Date("2026-03-10T00:00:00Z"),
      }),
    ).toEqual([]);
  });

  it("accepts correction package versions paired with matching correction tags", () => {
    expect(
      collectReleaseTagErrors({
        packageVersion: "2026.3.10-1",
        releaseTag: "v2026.3.10-1",
        now: new Date("2026-03-10T00:00:00Z"),
      }),
    ).toEqual([]);
  });

  it("rejects beta package versions paired with fallback correction tags", () => {
    expect(
      collectReleaseTagErrors({
        packageVersion: "2026.3.10-beta.1",
        releaseTag: "v2026.3.10-1",
        now: new Date("2026-03-10T00:00:00Z"),
      }),
    ).toContainEqual(expect.stringContaining("does not match package.json version"));
  });
});

describe("collectReleasePackageMetadataErrors", () => {
  /**
   * The metadata a release is allowed to publish. `bin` carries BOTH command
   * names and both point at the one launcher: `easy` is the command since the
   * rename, `openclaw` keeps working for a release, and `easy.mjs` is the file
   * they share. Every case below starts from this and breaks one field, so a
   * fixture can never drift into "valid except for something nobody noticed".
   */
  function releasePackage(overrides: Partial<PackageJson> = {}): PackageJson {
    return {
      name: "easy",
      description: "Multi-channel AI gateway with extensible messaging integrations",
      license: "MIT",
      repository: { url: "git+https://github.com/openclaw/openclaw.git" },
      bin: { easy: "easy.mjs", openclaw: "easy.mjs" },
      peerDependencies: { "node-llama-cpp": "3.16.2" },
      peerDependenciesMeta: { "node-llama-cpp": { optional: true } },
      ...overrides,
    };
  }

  it("validates the expected npm package metadata", () => {
    expect(collectReleasePackageMetadataErrors(releasePackage())).toEqual([]);
  });

  it("requires both command names to point at the launcher", () => {
    expect(collectReleasePackageMetadataErrors(releasePackage({ bin: { openclaw: "easy.mjs" } }))).toContain(
      'package.json bin.easy must be "easy.mjs"; found "".',
    );
    expect(collectReleasePackageMetadataErrors(releasePackage({ bin: { easy: "easy.mjs" } }))).toContain(
      'package.json bin.openclaw must be "easy.mjs"; found "".',
    );
  });

  it("rejects a command name still pointing at the retired launcher", () => {
    expect(
      collectReleasePackageMetadataErrors(releasePackage({ bin: { easy: "easy.mjs", openclaw: "openclaw.mjs" } })),
    ).toContain('package.json bin.openclaw must be "easy.mjs"; found "openclaw.mjs".');
  });

  it("requires node-llama-cpp to stay an optional peer", () => {
    expect(collectReleasePackageMetadataErrors(releasePackage({ peerDependenciesMeta: undefined }))).toContain(
      'package.json peerDependenciesMeta["node-llama-cpp"].optional must be true.',
    );
  });
});
