import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { PlayerOneConfig } from "../config/config.js";
import { buildServiceEnvironment } from "../daemon/service-env.js";
import { claimGatewayProcessOwnership } from "../infra/gateway-process-context.js";
import {
  CLI_GATEWAY_CREDENTIAL_FILE_MODE,
  readCliGatewayCredential,
  resolveCliGatewayCredentialPath,
  syncCliGatewayCredential,
  withCliGatewayCredential,
} from "./cli-credential-file.js";
import { resolveGatewayConnectionAuth } from "./connection-auth.js";
import { resolveGatewayProbeAuthWithSecretInputs } from "./probe-auth.js";

/**
 * #786: on a bare-metal host the gateway leaves its token where a host shell's
 * CLI can read it, for the service user only. Placeholders only: nothing here
 * is a real credential.
 */

const FILE_TOKEN = "placeholder-token-from-file"; // pragma: allowlist secret
const ENV_TOKEN = "placeholder-token-from-env"; // pragma: allowlist secret
const FLAG_TOKEN = "placeholder-token-from-flag"; // pragma: allowlist secret

// Markers systemd sets on every service it starts; the writer keys on them.
const SYSTEMD_MARKERS = { INVOCATION_ID: "0123456789abcdef", JOURNAL_STREAM: "8:12345" };

let stateDir: string;
let env: NodeJS.ProcessEnv;

function credentialPath(): string {
  return resolveCliGatewayCredentialPath(env);
}

function writeCredential(content: string, mode: number): string {
  const file = credentialPath();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, content, { mode });
  fs.chmodSync(file, mode);
  return file;
}

function permissions(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

/** A local gateway whose token is a reference this process cannot resolve, as on bare metal. */
function unresolvableLocalTokenConfig(): PlayerOneConfig {
  return {
    gateway: {
      mode: "local",
      auth: {
        mode: "token",
        token: { source: "env", provider: "default", id: "MISSING_GATEWAY_TOKEN_REF" },
      },
    },
    secrets: { providers: { default: { source: "env" } } },
  } as PlayerOneConfig;
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "cli-credential-file-"));
  env = { PLAYER_ONE_STATE_DIR: stateDir } as NodeJS.ProcessEnv;
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

describe("the gateway writes the CLI credential (#786)", () => {
  it("under systemd in token mode, writes the token for the service user only", async () => {
    const outcome = await syncCliGatewayCredential({
      auth: { mode: "token", token: FILE_TOKEN },
      env: { ...env, ...SYSTEMD_MARKERS },
      platform: "linux",
    });
    expect(outcome).toBe("written");
    const file = credentialPath();
    expect(file).toBe(path.join(stateDir, "credentials", "gateway-cli-token"));
    expect(fs.readFileSync(file, "utf8")).toBe(`${FILE_TOKEN}\n`);
    // Owner read and write only: nothing for the group, nothing for others.
    expect(permissions(file)).toBe(CLI_GATEWAY_CREDENTIAL_FILE_MODE);
    expect(permissions(file) & 0o077).toBe(0);
    expect(permissions(path.dirname(file)) & 0o077).toBe(0);
    if (typeof process.getuid === "function") {
      expect(fs.statSync(file).uid).toBe(process.getuid());
    }
  });

  it("tightens a loose file it replaces", async () => {
    const file = writeCredential("stale-placeholder\n", 0o644);
    await syncCliGatewayCredential({
      auth: { mode: "token", token: FILE_TOKEN },
      env: { ...env, ...SYSTEMD_MARKERS },
      platform: "linux",
    });
    expect(fs.readFileSync(file, "utf8")).toBe(`${FILE_TOKEN}\n`);
    expect(permissions(file)).toBe(0o600);
  });

  it("replaces a symlink at the path instead of writing through it", async () => {
    const elsewhere = path.join(stateDir, "elsewhere");
    fs.writeFileSync(elsewhere, "untouched\n", { mode: 0o644 });
    fs.mkdirSync(path.dirname(credentialPath()), { recursive: true });
    fs.symlinkSync(elsewhere, credentialPath());

    await syncCliGatewayCredential({
      auth: { mode: "token", token: FILE_TOKEN },
      env: { ...env, ...SYSTEMD_MARKERS },
      platform: "linux",
    });

    expect(fs.lstatSync(credentialPath()).isFile()).toBe(true);
    expect(permissions(credentialPath())).toBe(0o600);
    expect(fs.readFileSync(elsewhere, "utf8")).toBe("untouched\n");
    expect(permissions(elsewhere)).toBe(0o644);
  });

  it("does nothing outside systemd (Kubernetes, a foreground run)", async () => {
    const outcome = await syncCliGatewayCredential({
      auth: { mode: "token", token: FILE_TOKEN },
      // What a tenant pod's gateway sees: supervised by start.sh, not by systemd.
      env: { ...env, PLAYER_ONE_SUPERVISED: "1", KUBERNETES_SERVICE_HOST: "10.0.0.1" },
      platform: "linux",
    });
    expect(outcome).toBe("skipped");
    expect(fs.existsSync(credentialPath())).toBe(false);
  });

  it("removes the file when the gateway no longer uses a token", async () => {
    writeCredential(`${FILE_TOKEN}\n`, 0o600);
    const outcome = await syncCliGatewayCredential({
      auth: { mode: "password" },
      env: { ...env, ...SYSTEMD_MARKERS },
      platform: "linux",
    });
    expect(outcome).toBe("removed");
    expect(fs.existsSync(credentialPath())).toBe(false);
  });
});

describe("the CLI reads the credential only when it is private (#786)", () => {
  it("reads a 0600 file owned by this user", () => {
    writeCredential(`${FILE_TOKEN}\n`, 0o600);
    expect(readCliGatewayCredential(env)).toBe(FILE_TOKEN);
  });

  it.each([0o640, 0o604, 0o644, 0o660])("refuses a file with mode %o (group or others can read it)", (mode) => {
    writeCredential(`${FILE_TOKEN}\n`, mode);
    expect(readCliGatewayCredential(env)).toBeUndefined();
  });

  it("refuses a symlink, even to a private file", () => {
    const target = path.join(stateDir, "target");
    fs.writeFileSync(target, `${FILE_TOKEN}\n`, { mode: 0o600 });
    fs.mkdirSync(path.dirname(credentialPath()), { recursive: true });
    fs.symlinkSync(target, credentialPath());
    expect(readCliGatewayCredential(env)).toBeUndefined();
  });

  it("is absent, not empty, when there is no file", () => {
    expect(readCliGatewayCredential(env)).toBeUndefined();
    expect(withCliGatewayCredential(env)).toBe(env);
  });
});

describe("CLI credential resolution order (#786)", () => {
  beforeEach(() => {
    writeCredential(`${FILE_TOKEN}\n`, 0o600);
  });

  it("uses the file for the local gateway when no flag or environment gives a token", async () => {
    const auth = await resolveGatewayConnectionAuth({ config: unresolvableLocalTokenConfig(), env });
    expect(auth.token).toBe(FILE_TOKEN);
  });

  it("the environment wins over the file", async () => {
    const auth = await resolveGatewayConnectionAuth({
      config: unresolvableLocalTokenConfig(),
      env: { ...env, PLAYER_ONE_GATEWAY_TOKEN: ENV_TOKEN },
    });
    expect(auth.token).toBe(ENV_TOKEN);
  });

  it("a flag wins over the environment and the file", async () => {
    const auth = await resolveGatewayConnectionAuth({
      config: unresolvableLocalTokenConfig(),
      env: { ...env, PLAYER_ONE_GATEWAY_TOKEN: ENV_TOKEN },
      explicitAuth: { token: FLAG_TOKEN },
    });
    expect(auth.token).toBe(FLAG_TOKEN);
  });

  it("without the file, the unresolved reference still fails as before", async () => {
    fs.rmSync(credentialPath());
    await expect(resolveGatewayConnectionAuth({ config: unresolvableLocalTokenConfig(), env })).rejects.toThrow(
      "gateway.auth.token",
    );
  });

  it("never sends the local token to a remote gateway", async () => {
    const config = {
      ...unresolvableLocalTokenConfig(),
      gateway: { ...unresolvableLocalTokenConfig().gateway, mode: "remote", remote: { url: "wss://remote.example" } },
    } as PlayerOneConfig;
    const token = await resolveGatewayConnectionAuth({ config, env }).then(
      (auth) => auth.token,
      () => undefined,
    );
    expect(token).not.toBe(FILE_TOKEN);
  });

  it.each(["cli", "env"] as const)("never sends the local token to a %s URL override", async (source) => {
    const token = await resolveGatewayConnectionAuth({
      config: unresolvableLocalTokenConfig(),
      env,
      urlOverride: "wss://elsewhere.example",
      urlOverrideSource: source,
    }).then(
      (auth) => auth.token,
      () => undefined,
    );
    expect(token).not.toBe(FILE_TOKEN);
  });

  it("the gateway process never reads its own CLI credential", () => {
    const ownership = claimGatewayProcessOwnership();
    try {
      expect(withCliGatewayCredential(env)).toBe(env);
    } finally {
      ownership.release();
    }
    expect(withCliGatewayCredential(env).PLAYER_ONE_GATEWAY_TOKEN).toBe(FILE_TOKEN);
  });
});

describe("`1p gateway status` on a bare-metal host (#786 follow-up)", () => {
  // The shape a bare-metal tenant has: the token lives in the vault, which only
  // the gateway's broker session can open, and the unit is a generated one.
  function vaultTokenConfig(): PlayerOneConfig {
    return {
      gateway: {
        mode: "local",
        bind: "loopback",
        port: 18789,
        auth: { mode: "token", token: { source: "vault", provider: "player-one", id: "gateway-auth-token" } },
      },
    } as PlayerOneConfig;
  }

  /**
   * The environment `gatherDaemonStatus` resolves the probe's credentials with:
   * the shell's, merged with the unit's own (`loadDaemonConfigContext`). A
   * generated unit always carries PLAYER_ONE_SERVICE_KIND=gateway, which makes the
   * local token config-first, so an env-only stand-in never got a look in.
   */
  function statusProbeEnv(): NodeJS.ProcessEnv {
    const unitEnv = buildServiceEnvironment({
      env: { HOME: os.homedir(), PLAYER_ONE_STATE_DIR: stateDir },
      port: 18789,
      platform: "linux",
    });
    expect(unitEnv.PLAYER_ONE_SERVICE_KIND).toBe("gateway");
    return { ...env, ...unitEnv } as NodeJS.ProcessEnv;
  }

  beforeEach(() => {
    writeCredential(`${FILE_TOKEN}\n`, 0o600);
  });

  it("the daemon probe authenticates with the file when the config token is a vault reference", async () => {
    const auth = await resolveGatewayProbeAuthWithSecretInputs({
      cfg: vaultTokenConfig(),
      mode: "local",
      env: statusProbeEnv(),
      explicitAuth: {},
    });
    expect(auth.token).toBe(FILE_TOKEN);
  });

  it("a flag still wins over the file", async () => {
    const auth = await resolveGatewayProbeAuthWithSecretInputs({
      cfg: vaultTokenConfig(),
      mode: "local",
      env: statusProbeEnv(),
      explicitAuth: { token: FLAG_TOKEN },
    });
    expect(auth.token).toBe(FLAG_TOKEN);
  });

  it("a remote probe never gets the file's token", async () => {
    const cfg = vaultTokenConfig();
    const config = {
      ...cfg,
      gateway: { ...cfg.gateway, mode: "remote", remote: { url: "wss://remote.example" } },
    } as PlayerOneConfig;
    const token = await resolveGatewayProbeAuthWithSecretInputs({
      cfg: config,
      mode: "remote",
      env: statusProbeEnv(),
      explicitAuth: {},
    }).then(
      (auth) => auth.token,
      () => undefined,
    );
    expect(token).not.toBe(FILE_TOKEN);
  });

  it("without the file, the vault reference still fails as before", async () => {
    fs.rmSync(credentialPath());
    await expect(
      resolveGatewayProbeAuthWithSecretInputs({ cfg: vaultTokenConfig(), mode: "local", env: statusProbeEnv() }),
    ).rejects.toThrow("gateway.auth.token");
  });

  it("the gateway process never falls back to its own file", async () => {
    const ownership = claimGatewayProcessOwnership();
    try {
      await expect(
        resolveGatewayProbeAuthWithSecretInputs({ cfg: vaultTokenConfig(), mode: "local", env: statusProbeEnv() }),
      ).rejects.toThrow("gateway.auth.token");
    } finally {
      ownership.release();
    }
  });
});
