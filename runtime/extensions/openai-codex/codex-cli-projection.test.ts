import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AuthProfileStore, CliProjectionFileContext } from "player-one/plugin-sdk/provider-sign-in";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CODEX_CLI_PROJECTION_PROFILE_ID, codexCliProjection, projectCodexCliFile } from "./codex-cli-projection.js";

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openai-codex-proj-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function home() {
  const h = path.join(tmp, "home");
  fs.mkdirSync(h, { recursive: true });
  return h;
}

function makeFileCtx(homeDir: string): CliProjectionFileContext {
  const resolvePath = (relativePath: string) => path.join(homeDir, relativePath);
  const resolveRealPath = (relativePath: string) => {
    const credPath = resolvePath(relativePath);
    const dir = path.dirname(credPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return path.join(fs.realpathSync(dir), path.basename(credPath));
  };
  return {
    homeDir,
    resolvePath,
    resolveRealPath,
    readJson: (filePath) => {
      try {
        return JSON.parse(fs.readFileSync(filePath, "utf8"));
      } catch {
        return null;
      }
    },
    writeJsonAtomic: (filePath, data) => {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
      fs.chmodSync(filePath, 0o600);
      fs.chmodSync(path.dirname(filePath), 0o700);
    },
  };
}

function b64url(obj: Record<string, unknown>) {
  return Buffer.from(JSON.stringify(obj)).toString("base64url");
}

describe("projectCodexCliFile", () => {
  it("creates ~/.codex/auth.json with the tokens shape (0600 file, 0700 dir)", () => {
    const h = home();
    const result = projectCodexCliFile({ access: "acc", accountId: "acct-1", idToken: "idt" }, makeFileCtx(h));
    expect(result.provisioned).toBe(true);
    if (!result.provisioned) {
      return;
    }
    const authPath = path.join(h, ".codex", "auth.json");
    expect(fs.existsSync(authPath)).toBe(true);
    expect(result.path.endsWith(path.join(".codex", "auth.json"))).toBe(true);
    const data = JSON.parse(fs.readFileSync(authPath, "utf8"));
    expect(data.tokens.access_token).toBe("acc");
    expect(data.tokens.refresh_token).toBe("");
    expect(data.tokens.account_id).toBe("acct-1");
    expect(data.tokens.id_token).toBe("idt");
    expect(typeof data.last_refresh).toBe("string");
    expect(fs.statSync(authPath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(h, ".codex")).mode & 0o777).toBe(0o700);
    expect(codexCliProjection.hasCredentialFile(makeFileCtx(h))).toBe(true);
  });

  it("preserves unknown fields but refreshes id_token to the current access token", () => {
    const h = home();
    const dir = path.join(h, ".codex");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "auth.json"),
      JSON.stringify({
        OPENAI_API_KEY: "sk-x",
        tokens: { id_token: "stale", refresh_token: "earlier", custom: "keep" },
      }),
    );
    const result = projectCodexCliFile({ access: "acc" }, makeFileCtx(h));
    expect(result.provisioned).toBe(true);
    const data = JSON.parse(fs.readFileSync(path.join(dir, "auth.json"), "utf8"));
    expect(data.OPENAI_API_KEY).toBe("sk-x");
    expect(data.tokens.custom).toBe("keep");
    expect(data.tokens.id_token).toBe("acc");
    expect(data.tokens.access_token).toBe("acc");
    expect(data.tokens.refresh_token).toBe("");
  });

  it("never writes Arc's refresh token, so only Arc can refresh the sign-in", () => {
    const h = home();
    const result = codexCliProjection.projectCredential({
      ...makeFileCtx(h),
      credential: {
        type: "oauth",
        provider: "openai-codex",
        access: "acc",
        refresh: "arc-refresh",
        expires: Date.now() + 60_000,
      },
    });
    expect(result.provisioned).toBe(true);
    expect(fs.readFileSync(path.join(h, ".codex", "auth.json"), "utf8")).not.toContain("arc-refresh");
  });

  it("derives account_id from the access-token JWT when not passed", () => {
    const h = home();
    const access = `${b64url({ alg: "none" })}.${b64url({
      "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-jwt" },
    })}.sig`;
    const result = projectCodexCliFile({ access }, makeFileCtx(h));
    expect(result.provisioned).toBe(true);
    const data = JSON.parse(fs.readFileSync(path.join(h, ".codex", "auth.json"), "utf8"));
    expect(data.tokens.account_id).toBe("acct-from-jwt");
  });

  it("refuses when the access token is missing", () => {
    const h = home();
    const result = projectCodexCliFile({ access: "" }, makeFileCtx(h));
    expect(result).toEqual({ provisioned: false, reason: "missing_tokens" });
    expect(fs.existsSync(path.join(h, ".codex", "auth.json"))).toBe(false);
  });

  it("pins profile selection strictly to openai-codex:default", () => {
    const store: AuthProfileStore = {
      version: 1,
      profiles: {
        "openai-codex:named": {
          type: "oauth",
          provider: "openai-codex",
          access: "a",
          refresh: "r",
          expires: Date.now() + 60_000,
        },
      },
    };
    expect(
      codexCliProjection.selectProfile?.({
        provider: "openai-codex",
        harness: "codex",
        store,
        resolveDefault: () => "openai-codex:named",
      }),
    ).toBeUndefined();

    store.profiles[CODEX_CLI_PROJECTION_PROFILE_ID] = {
      type: "oauth",
      provider: "openai-codex",
      access: "a",
      refresh: "r",
      expires: Date.now() + 60_000,
    };
    expect(
      codexCliProjection.selectProfile?.({
        provider: "openai-codex",
        harness: "codex",
        store,
        resolveDefault: () => "openai-codex:named",
      }),
    ).toBe(CODEX_CLI_PROJECTION_PROFILE_ID);
  });
});
