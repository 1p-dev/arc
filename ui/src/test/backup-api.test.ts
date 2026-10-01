/**
 * The Backups page's RPC wrappers: errors carry the runtime's code and
 * details, every refusal code has plain words (the tables are exhaustive over
 * the contract types, so a new code does not compile without words), and a
 * selection goes on the wire as "all" plus exclusions or as picked ids.
 */
import { describe, expect, it, vi } from "vitest";
import {
  BackupRpcError,
  MOVE_REFUSAL_WORDS,
  PREVIEW_BLOCKER_WORDS,
  REAUTH_REFUSAL_WORDS,
  UNLOCK_REFUSAL_WORDS,
  createBackupApi,
  describeBackupError,
  selectionToWire,
} from "@/gateway/backupApi";

function gatewayAnswering(answer: unknown) {
  return { request: vi.fn(async () => answer) };
}

describe("backup RPC errors", () => {
  it("keeps the runtime's code, method and details", async () => {
    const api = createBackupApi(
      gatewayAnswering({
        ok: false,
        error: { code: "part_too_large", message: "part 3 is over 1 GB", details: { refusalDetail: { partNumber: 3, bytes: 1.5 * 1024 ** 3 } } },
      }) as never,
    );
    const err = await api.issueMove({ reauth: { password: "pw" } }).catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(BackupRpcError);
    const rpc = err as BackupRpcError;
    expect(rpc.code).toBe("part_too_large");
    expect(rpc.method).toBe("backup.move.issue");
    expect(rpc.refusalDetail).toEqual({ partNumber: 3, bytes: 1.5 * 1024 ** 3 });
    // Sizes are decimal: 1.5 GiB is 1.61 GB.
    expect(describeBackupError(rpc)).toBe("Part 3 (1.61 GB) is larger than a move can carry. Download the backup instead.");
  });

  it("words a confirmation's blockers from its details", () => {
    const err = new BackupRpcError("backup.pull.confirm", "blocked", "blocked", {
      blockers: [{ code: "not_fresh", detail: null }, { code: "wont_fit", detail: { neededBytes: 10 } }],
    });
    expect(err.blockers.map((b) => b.code)).toEqual(["not_fresh", "wont_fit"]);
    expect(describeBackupError(err)).toBe(`${PREVIEW_BLOCKER_WORDS.not_fresh} ${PREVIEW_BLOCKER_WORDS.wont_fit}`);
  });

  it("words the password re-check, the passphrase and the unlock by method", () => {
    expect(describeBackupError(new BackupRpcError("backup.export.start", "reauth_locked", "x"))).toBe(REAUTH_REFUSAL_WORDS.reauth_locked);
    expect(describeBackupError(new BackupRpcError("backup.export.start", "reauth_unavailable", "x"))).toMatch(/Sign in to the web UI as an administrator/);
    expect(describeBackupError(new BackupRpcError("backup.export.start", "weak_passphrase", "x"))).toMatch(/at least 8 characters/);
    expect(describeBackupError(new BackupRpcError("backup.export.start", "passphrase_required", "x"))).toMatch(/Choose a passphrase/);
    expect(describeBackupError(new BackupRpcError("backup.import.unlock", "passphrase_required", "x"))).toBe(
      UNLOCK_REFUSAL_WORDS.passphrase_required,
    );
    expect(describeBackupError(new BackupRpcError("backup.import.unlock", "too_many_attempts", "x"))).toMatch(/15 minutes/);
    expect(describeBackupError(new BackupRpcError("backup.pull.start", "own_code", "x"))).toBe(MOVE_REFUSAL_WORDS.own_code);
    expect(describeBackupError(new BackupRpcError("backup.export.list", "list_failed", "the runtime's words"))).toBe("the runtime's words");
    expect(describeBackupError(new BackupRpcError("backup.export.estimate", "x", "unknown method: backup.export.estimate"))).toMatch(
      /isn't available on this runtime/,
    );
  });

  it("has words for every code, none empty", () => {
    for (const table of [REAUTH_REFUSAL_WORDS, UNLOCK_REFUSAL_WORDS, MOVE_REFUSAL_WORDS, PREVIEW_BLOCKER_WORDS]) {
      for (const [code, words] of Object.entries(table)) expect(words.length, code).toBeGreaterThan(10);
    }
  });
});

describe("selections on the wire", () => {
  it("sends select all as \"all\" with the unticked ids, never the ticked ones", () => {
    const { selection, exclude } = selectionToWire({
      chats: { mode: "all", except: ["c2", "c9"] },
      skills: { mode: "all", except: [] },
      agents: { mode: "some", ids: ["a1"] },
      jobs: { mode: "some", ids: [] },
    });
    expect(selection).toEqual({ chats: "all", skills: "all", agents: ["a1"] });
    expect(exclude).toEqual({ chats: ["c2", "c9"] });
  });

  it("leaves exclude out when nothing is unticked", () => {
    expect(selectionToWire({ chats: { mode: "all", except: [] } }).exclude).toBeUndefined();
  });
});
