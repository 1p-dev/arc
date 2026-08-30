import { describe, it, expect } from "vitest";
import {
  redactSecrets,
  restoreRedacted,
  isSecretKey,
  SECRET_SENTINEL,
} from "../../easyclaw/src/backup/redact.js";

describe("backup secret redaction", () => {
  it("redacts secret-named keys at any depth and leaves the rest intact", () => {
    const input = {
      name: "agent-1",
      apiKey: "sk-live-123", // secret-scan-ok (test fixture)
      nested: { token: "tok_abc", label: "ok" }, // secret-scan-ok (test fixture)
      env: { OPENAI_API_KEY: "x" },
      list: [{ password: "p", keep: 1 }], // secret-scan-ok (test fixture)
    };
    const out = redactSecrets(input) as Record<string, any>;
    expect(out.name).toBe("agent-1");
    expect(out.apiKey).toBe(SECRET_SENTINEL);
    expect(out.nested.token).toBe(SECRET_SENTINEL);
    expect(out.nested.label).toBe("ok");
    expect(out.env).toBe(SECRET_SENTINEL); // "env" is treated as secret-bearing
    expect(out.list[0].password).toBe(SECRET_SENTINEL);
    expect(out.list[0].keep).toBe(1);
    // input is not mutated
    expect(input.apiKey).toBe("sk-live-123");
  });

  it("preserves the live secret on collision and drops it when no live value", () => {
    const incoming = { id: "a", apiKey: SECRET_SENTINEL, name: "new" }; // secret-scan-ok (test fixture)
    const existing = { id: "a", apiKey: "sk-live-real", name: "old" }; // secret-scan-ok (test fixture)

    const restored = restoreRedacted(incoming, existing) as Record<string, any>;
    expect(restored.apiKey).toBe("sk-live-real"); // never wipe a live credential
    expect(restored.name).toBe("new");

    const restoredNew = restoreRedacted(incoming, null) as Record<string, any>;
    expect("apiKey" in restoredNew).toBe(false); // never write the literal sentinel
    expect(restoredNew.name).toBe("new");
  });

  it("classifies common secret key names", () => {
    for (const k of ["apiKey", "api_key", "token", "password", "credential", "privateKey", "env"]) {
      expect(isSecretKey(k)).toBe(true);
    }
    for (const k of ["name", "title", "id", "description"]) {
      expect(isSecretKey(k)).toBe(false);
    }
  });
});
