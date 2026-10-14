import { describe, expect, it } from "vitest";
import {
  LEGACY_PLATFORM_CREDENTIAL_ENV_NAMES,
  LEGACY_PLATFORM_CREDENTIAL_ENV_PREFIXES,
} from "../canon/legacy-names.js";
import { isPlatformCredentialEnvironmentKey } from "./platform-credential-env.js";

describe("platform credentials under an older build's names", () => {
  it("are still platform credentials, so a host that sets one cannot hand it to a child", () => {
    for (const name of LEGACY_PLATFORM_CREDENTIAL_ENV_NAMES) {
      expect(isPlatformCredentialEnvironmentKey(name), name).toBe(true);
    }
    for (const prefix of LEGACY_PLATFORM_CREDENTIAL_ENV_PREFIXES) {
      expect(isPlatformCredentialEnvironmentKey(`${prefix}CAPABILITY`), prefix).toBe(true);
    }
  });

  it("keeps the new names and leaves an ordinary setting alone", () => {
    expect(isPlatformCredentialEnvironmentKey("PLAYER_ONE_GATEWAY_TOKEN")).toBe(true);
    expect(isPlatformCredentialEnvironmentKey("PLAYER_ONE_VAULT_CAPABILITY")).toBe(true);
    expect(isPlatformCredentialEnvironmentKey("PLAYER_ONE_STATE_DIR")).toBe(false);
  });
});
