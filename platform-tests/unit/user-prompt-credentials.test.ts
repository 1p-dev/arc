/**
 * Characterisation pins for the legacy plaintext `user_prompt` credential
 * store, written by chunk 18 before the module moves into the runtime. The
 * store had no direct suite: the only exercise was indirect, through the
 * migration fixtures, which never touched the name guard, the file modes, the
 * atomic-write recovery or the listing filters.
 *
 * Every fixture value here is an obvious placeholder, never a credential
 * shape anything would accept.
 */
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resolveCredentialLayout } from "../../runtime/src/config/credential-paths.js";
import {
  credentialsRoot,
  deleteUserPromptCredential,
  InvalidCredentialNameError,
  listUserPromptCredentials,
  readUserPromptCredential,
  saveUserPromptCredential,
  USER_PROMPT_CREDENTIAL_NAME_RE,
  assertValidUserPromptCredentialName,
} from "../../runtime/src/vault/user-prompt-credentials.js";

const PLACEHOLDER = "not-a-real-secret-0000";

let home: string;
let previousPlayerOneHome: string | undefined;

beforeEach(async () => {
  // The env flip (1.2) collapsed this suite's two env names (the canonical
  // spelling it deleted and the legacy spelling it pointed at the tmpdir)
  // onto PLAYER_ONE_HOME, leaving a set-then-DELETE: every case then resolved the
  // REAL home and leaked state across cases (6 red on 5667c29ac). Post-flip
  // intent is one canonical saver and the tmpdir set; a whole-tree census of
  // the set-then-delete / duplicate-saver pattern found only this instance.
  previousPlayerOneHome = process.env.PLAYER_ONE_HOME;
  home = await mkdtemp(path.join(os.tmpdir(), "player-one-user-prompt-credentials-"));
  process.env.PLAYER_ONE_HOME = home;
});

afterEach(async () => {
  if (previousPlayerOneHome === undefined) delete process.env.PLAYER_ONE_HOME;
  else process.env.PLAYER_ONE_HOME = previousPlayerOneHome;
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
});

describe("user_prompt credential name guard", () => {
  it("admits the documented charset and rejects traversal, empty and over-long names", () => {
    for (const good of ["a", "A9", "service-api-key", "service.api_key", `${"n".repeat(128)}`]) {
      expect(USER_PROMPT_CREDENTIAL_NAME_RE.test(good), good).toBe(true);
      expect(() => assertValidUserPromptCredentialName(good)).not.toThrow();
    }
    for (const bad of [
      "",
      ".hidden",
      "-leading-dash",
      "_leading-underscore",
      "../escape",
      "dir/name",
      "dir\\name",
      "name with space",
      "naïve",
      "n".repeat(129),
    ]) {
      expect(USER_PROMPT_CREDENTIAL_NAME_RE.test(bad), bad).toBe(false);
      expect(() => assertValidUserPromptCredentialName(bad), bad).toThrow(
        InvalidCredentialNameError,
      );
    }
  });

  it("names the offending value and the rule in the error", () => {
    let thrown: unknown;
    try {
      assertValidUserPromptCredentialName("../escape");
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(InvalidCredentialNameError);
    expect((thrown as Error).name).toBe("InvalidCredentialNameError");
    expect((thrown as Error).message).toBe(
      'Invalid credential name "../escape". Use letters, digits, dot, dash, underscore (max 128 chars, must start with alphanumeric).',
    );
  });
});

describe("user_prompt credential root", () => {
  it("is the canon's legacy user-prompt namespace, resolved on every call", async () => {
    const expected = resolveCredentialLayout().legacyUserPromptCredentialsDir;
    expect(credentialsRoot()).toBe(expected);
    // Control: the expectation is not a constant. Move the home the canon reads
    // and the root must follow it, which is what proves the assertion above is
    // reading the resolver rather than a path this test happens to agree with.
    const otherHome = await mkdtemp(path.join(os.tmpdir(), "player-one-user-prompt-credentials-alt-"));
    try {
      process.env.PLAYER_ONE_HOME = otherHome;
      const moved = credentialsRoot();
      expect(moved).not.toBe(expected);
      expect(moved).toBe(resolveCredentialLayout().legacyUserPromptCredentialsDir);
      expect(moved.startsWith(path.resolve(otherHome))).toBe(true);
    } finally {
      process.env.PLAYER_ONE_HOME = home;
      await rm(otherHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
    }
  });
});

describe("saving a user_prompt credential", () => {
  it("writes the value atomically, owner-only, and leaves no temp file behind", async () => {
    const meta = await saveUserPromptCredential("service-api-key", PLACEHOLDER);

    expect(meta.name).toBe("service-api-key");
    expect(meta.path).toBe(path.join(credentialsRoot(), "service-api-key"));
    expect(meta.size).toBe(Buffer.byteLength(PLACEHOLDER, "utf-8"));
    expect(meta.updatedAt).toBeGreaterThan(0);

    expect(await readFile(meta.path, "utf-8")).toBe(PLACEHOLDER);
    expect(await readdir(credentialsRoot())).toEqual(["service-api-key"]);

    if (process.platform !== "win32") {
      expect((await stat(meta.path)).mode & 0o777).toBe(0o600);
      expect((await stat(credentialsRoot())).mode & 0o777).toBe(0o700);
    }
  });

  it("overwrites a prior value under the same name", async () => {
    await saveUserPromptCredential("rotating", `${PLACEHOLDER}-first`);
    const second = await saveUserPromptCredential("rotating", `${PLACEHOLDER}-second`);

    expect(await readFile(second.path, "utf-8")).toBe(`${PLACEHOLDER}-second`);
    expect(await readdir(credentialsRoot())).toEqual(["rotating"]);
  });

  it("refuses an empty or non-string value before touching the filesystem", async () => {
    await expect(saveUserPromptCredential("empty", "")).rejects.toThrow(
      "Credential value must be a non-empty string.",
    );
    await expect(saveUserPromptCredential("wrong-type", 42 as unknown as string)).rejects.toThrow(
      "Credential value must be a non-empty string.",
    );
    // Control for the assertion above: the same name IS writable, so "nothing
    // was written" is a fact about the refusal and not about the fixture.
    await expect(readdir(credentialsRoot())).rejects.toMatchObject({ code: "ENOENT" });
    await saveUserPromptCredential("empty", PLACEHOLDER);
    expect(await readdir(credentialsRoot())).toEqual(["empty"]);
  });

  it("refuses an invalid name before touching the filesystem", async () => {
    await expect(saveUserPromptCredential("../escape", PLACEHOLDER)).rejects.toThrow(
      InvalidCredentialNameError,
    );
    await expect(readdir(credentialsRoot())).rejects.toMatchObject({ code: "ENOENT" });
  });
});

describe("reading a user_prompt credential", () => {
  it("returns the stored value, and null when there is none", async () => {
    await saveUserPromptCredential("present", PLACEHOLDER);
    expect(await readUserPromptCredential("present")).toBe(PLACEHOLDER);
    expect(await readUserPromptCredential("absent")).toBeNull();
  });

  it("surfaces a non-ENOENT failure rather than reporting the credential missing", async () => {
    if (process.platform === "win32") return;
    if (process.getuid?.() === 0) return; // root ignores the mode
    await saveUserPromptCredential("unreadable", PLACEHOLDER);
    await chmod(path.join(credentialsRoot(), "unreadable"), 0o000);
    await expect(readUserPromptCredential("unreadable")).rejects.toMatchObject({
      code: "EACCES",
    });
  });

  it("rejects an invalid name rather than reading through it", async () => {
    await expect(readUserPromptCredential("../../etc/passwd")).rejects.toThrow(
      InvalidCredentialNameError,
    );
  });
});

describe("listing user_prompt credentials", () => {
  it("returns an empty list when the root does not exist", async () => {
    expect(await listUserPromptCredentials()).toEqual([]);
  });

  it("skips temp files, names outside the charset and unreadable entries", async () => {
    await saveUserPromptCredential("kept-one", PLACEHOLDER);
    await saveUserPromptCredential("kept-two", `${PLACEHOLDER}-longer`);
    const root = credentialsRoot();
    // `kept-one.tmp` passes the name charset, so only the explicit `.tmp` check
    // drops it; `not a name` fails the charset; `subdir` passes both and is
    // dropped by the read guard (EISDIR).
    await writeFile(path.join(root, "kept-one.tmp"), PLACEHOLDER, { mode: 0o600 });
    await writeFile(path.join(root, "not a name"), PLACEHOLDER, { mode: 0o600 });
    await mkdir(path.join(root, "subdir"), { recursive: true });

    const listed = await listUserPromptCredentials();
    expect(listed.map((entry) => entry.name).sort()).toEqual(["kept-one", "kept-two"]);
    expect(listed.find((entry) => entry.name === "kept-two")).toEqual({
      name: "kept-two",
      path: path.join(root, "kept-two"),
      size: Buffer.byteLength(`${PLACEHOLDER}-longer`, "utf-8"),
      // The listing does not stat, so it reports 0 rather than a wrong mtime.
      updatedAt: 0,
    });
    // Control: the entries the listing dropped are genuinely on disk, so the
    // absence above is the filter working and not an empty directory.
    expect((await readdir(root)).sort()).toEqual([
      "kept-one",
      "kept-one.tmp",
      "kept-two",
      "not a name",
      "subdir",
    ]);
  });
});

describe("deleting a user_prompt credential", () => {
  it("reports whether anything was removed instead of throwing", async () => {
    await saveUserPromptCredential("doomed", PLACEHOLDER);
    expect(await deleteUserPromptCredential("doomed")).toBe(true);
    expect(await deleteUserPromptCredential("doomed")).toBe(false);
    expect(await readUserPromptCredential("doomed")).toBeNull();
  });

  it("rejects an invalid name rather than unlinking through it", async () => {
    await expect(deleteUserPromptCredential("../escape")).rejects.toThrow(
      InvalidCredentialNameError,
    );
  });
});
