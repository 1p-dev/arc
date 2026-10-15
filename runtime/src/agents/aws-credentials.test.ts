import fs from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bedrockHostCredentialsEnabled, detectAwsCredentialSource } from "./aws-credentials.js";

describe("detectAwsCredentialSource", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("looks for a Bedrock API key, a key pair, a profile, container and web identity credentials, in that order", () => {
    const all = {
      AWS_BEARER_TOKEN_BEDROCK: "fixture-bedrock-key", // secret-scan-ok: fake fixture
      AWS_ACCESS_KEY_ID: "AKIDFIXTURE",
      AWS_SECRET_ACCESS_KEY: "fixture-secret", // secret-scan-ok: fake fixture
      AWS_PROFILE: "fixture",
      AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/fixture",
      AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/fixture-token",
      AWS_ROLE_ARN: "arn:aws:iam::000000000000:role/fixture",
    };
    expect(detectAwsCredentialSource(all)?.kind).toBe("bearer-token");
    const { AWS_BEARER_TOKEN_BEDROCK: _bearer, ...keyPair } = all;
    expect(detectAwsCredentialSource(keyPair)).toEqual({
      kind: "access-key",
      envVars: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
      label: "AWS_ACCESS_KEY_ID + AWS_SECRET_ACCESS_KEY",
    });
    const { AWS_ACCESS_KEY_ID: _id, AWS_SECRET_ACCESS_KEY: _secret, ...profile } = keyPair;
    expect(detectAwsCredentialSource(profile)?.kind).toBe("profile");
    const { AWS_PROFILE: _profile, ...container } = profile;
    expect(detectAwsCredentialSource(container)?.kind).toBe("container");
    const { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: _uri, ...webIdentity } = container;
    expect(detectAwsCredentialSource(webIdentity)?.kind).toBe("web-identity");
    expect(detectAwsCredentialSource({ AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://169.254.170.23/v1" })?.kind).toBe(
      "container",
    );
  });

  it("needs both halves of a key pair, and a role beside a web identity token", () => {
    expect(detectAwsCredentialSource({ AWS_ACCESS_KEY_ID: "AKIDFIXTURE" })).toBeUndefined();
    expect(detectAwsCredentialSource({ AWS_SECRET_ACCESS_KEY: "fixture-secret" })).toBeUndefined(); // secret-scan-ok: fake fixture
    expect(detectAwsCredentialSource({ AWS_WEB_IDENTITY_TOKEN_FILE: "/var/run/fixture-token" })).toBeUndefined();
    expect(detectAwsCredentialSource({ AWS_PROFILE: "   " })).toBeUndefined();
    expect(detectAwsCredentialSource({})).toBeUndefined();
  });

  it("reads no file: a default profile in ~/.aws or an instance role needs the opt-in", () => {
    const readFile = vi.spyOn(fs, "readFileSync");
    const exists = vi.spyOn(fs, "existsSync");
    expect(detectAwsCredentialSource({ HOME: "/home/fixture", AWS_REGION: "us-east-1" })).toBeUndefined();
    expect(readFile).not.toHaveBeenCalled();
    expect(exists).not.toHaveBeenCalled();
  });
});

describe("bedrockHostCredentialsEnabled", () => {
  it("answers from the environment, the opt-in turns it on, and enabled false turns it off", () => {
    expect(bedrockHostCredentialsEnabled(undefined, {})).toBe(false);
    expect(bedrockHostCredentialsEnabled(undefined, { AWS_PROFILE: "fixture" })).toBe(true);
    expect(bedrockHostCredentialsEnabled({ models: { bedrockDiscovery: { enabled: true } } }, {})).toBe(true);
    expect(
      bedrockHostCredentialsEnabled({ models: { bedrockDiscovery: { enabled: false } } }, { AWS_PROFILE: "fixture" }),
    ).toBe(false);
  });
});
