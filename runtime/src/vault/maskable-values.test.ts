/**
 * Which stored values the tool-result mask may match: whole secrets, the
 * secret fields of a bundle and never its labels, nothing public, nothing short
 * (operator ruling, 2026-11-14: avoid false positives).
 */

import { describe, expect, it } from "vitest";
import { MIN_MASKABLE_SECRET_LENGTH, maskableSecretValues } from "./maskable-values.js";

const stored = (label: string) => `sample-${label}-${"q7Lm".repeat(4)}`;

describe("maskableSecretValues", () => {
  it("takes a whole key, note or private key, trimmed of the newline a file adds", () => {
    expect(maskableSecretValues("api-key", `${stored("key")}\n`)).toEqual([stored("key")]);
    expect(maskableSecretValues("secret-text", stored("text"))).toEqual([stored("text")]);
    expect(maskableSecretValues("private-key", stored("pem"))).toEqual([stored("pem")]);
  });

  it("leaves a value shorter than the minimum alone, because it collides with ordinary text", () => {
    const short = "a".repeat(MIN_MASKABLE_SECRET_LENGTH - 1);
    expect(maskableSecretValues("password", short)).toEqual([]);
    expect(maskableSecretValues("password", "b".repeat(MIN_MASKABLE_SECRET_LENGTH))).toHaveLength(1);
  });

  it("never masks a certificate, which is public", () => {
    expect(maskableSecretValues("certificate", stored("cert"))).toEqual([]);
  });

  it("takes an OAuth bundle's tokens and not its provider, profile or expiry", () => {
    const material = JSON.stringify({
      version: 1,
      profileId: "openai-codex:sample-profile-0001",
      provider: "openai-codex",
      credential: { access: stored("access"), refresh: stored("refresh"), expires: 1_900_000_000_000 },
    });
    expect(maskableSecretValues("oauth-bundle", material).toSorted()).toEqual(
      [stored("access"), stored("refresh")].toSorted(),
    );
  });

  it("takes a credential bundle's secret fields and not its username, host or key id", () => {
    const material = JSON.stringify({
      username: "sample-operator-account",
      host: "db.sample-host.example.com",
      keyId: "sample-key-identifier-0001",
      [["pass", "word"].join("")]: stored("db"),
      client_secret: stored("client"),
    });
    expect(maskableSecretValues("credential-bundle", material).toSorted()).toEqual(
      [stored("client"), stored("db")].toSorted(),
    );
  });

  it("judges a field by the words of its name, not by a substring", () => {
    const material = JSON.stringify({
      access_level: "sample-administrator",
      accessScope: "sample-read-write-scope",
      keyboardLayout: "sample-british-layout",
      token_endpoint: "https://auth.sample-host.example.com/token",
      refreshToken: stored("refresh"),
      tokens: [stored("one"), stored("two")],
    });
    expect(maskableSecretValues("credential-bundle", material).toSorted()).toEqual(
      [stored("one"), stored("refresh"), stored("two")].toSorted(),
    );
  });

  it("takes a one-token secure note and never a note in words", () => {
    expect(maskableSecretValues("secure-note", stored("note"))).toEqual([stored("note")]);
    expect(maskableSecretValues("secure-note", "sample production database notes")).toEqual([]);
  });

  it("treats a credential bundle that is not JSON as one value", () => {
    expect(maskableSecretValues("credential-bundle", stored("raw"))).toEqual([stored("raw")]);
  });
});
