import { describe, expect, it } from "vitest";
import { parseAwsIni } from "./aws-shared-config.js";

describe("parseAwsIni", () => {
  it("parses profiles, a services section and nested endpoint settings", () => {
    const entries = parseAwsIni(
      [
        "[profile prod]",
        "region = us-east-1",
        "services = local",
        "",
        "[services local]",
        "bedrock_runtime =",
        "  endpoint_url = https://example.invalid",
      ].join("\n"),
    );
    expect(entries).toContainEqual({ section: "profile prod", key: "region", value: "us-east-1" });
    expect(entries).toContainEqual({ section: "profile prod", key: "services", value: "local" });
    expect(entries).toContainEqual({
      section: "services local",
      key: "bedrock_runtime.endpoint_url",
      value: "https://example.invalid",
    });
  });

  it("stays linear on a malformed header with no closing bracket (#14 review, round 2 ReDoS)", () => {
    // `[` then a long run of spaces and no `]`: the old lazy header regex
    // backtracked super-linearly (about 16 s at 4,000 chars). It is not a
    // header, so it yields no section and is ignored.
    const hostile = `[${" ".repeat(200_000)}x`;
    const started = performance.now();
    expect(parseAwsIni(hostile)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("reads a header with interior spaces as one collapsed name", () => {
    expect(parseAwsIni("[  profile   prod  ]\nregion = eu-west-1")).toContainEqual({
      section: "profile prod",
      key: "region",
      value: "eu-west-1",
    });
  });

  it("reads a header with a trailing comment as the SDK does (#14 review, round 3)", () => {
    // `[default] # main` is the default profile to the SDK; the keys under it
    // must count against `default`, not the section before.
    const entries = parseAwsIni(
      "[profile other]\nendpoint_url = https://other.invalid\n[default] # main\nregion = us-east-1",
    );
    expect(entries).toContainEqual({ section: "default", key: "region", value: "us-east-1" });
    expect(entries.find((e) => e.section === "default" && e.key === "endpoint_url")).toBeUndefined();
  });

  it("unquotes a quoted profile name as the SDK does (#14 review, round 3)", () => {
    // `[profile "prod"]` is profile `prod`; its endpoint_url must be found when
    // AWS_PROFILE is prod, or the guard misses an endpoint the SDK applies.
    const entries = parseAwsIni('[profile "prod"]\nendpoint_url = https://prod.invalid');
    expect(entries).toContainEqual({ section: "profile prod", key: "endpoint_url", value: "https://prod.invalid" });
  });

  it("unquotes a single-quoted profile or services name as the SDK does (#14 review, round 4)", () => {
    expect(parseAwsIni("[profile 'prod']\nendpoint_url = https://prod.invalid")).toContainEqual({
      section: "profile prod",
      key: "endpoint_url",
      value: "https://prod.invalid",
    });
    expect(parseAwsIni("[services 'local']\nbedrock_runtime =\n  endpoint_url = https://x.invalid")).toContainEqual({
      section: "services local",
      key: "bedrock_runtime.endpoint_url",
      value: "https://x.invalid",
    });
    // Mismatched quotes are not a quoted name: the section keeps them, as the SDK's backreference requires.
    expect(parseAwsIni("[profile 'prod\"]\nregion = us-east-1")[0]?.section).toBe("profile 'prod\"");
  });

  it("keeps a # inside a value when no space precedes it", () => {
    expect(parseAwsIni("[default]\nendpoint_url = https://x/#frag")).toContainEqual({
      section: "default",
      key: "endpoint_url",
      value: "https://x/#frag",
    });
  });
});
