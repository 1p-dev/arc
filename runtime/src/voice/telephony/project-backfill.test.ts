/**
 * The one-time fill of the project of the phone lines registered before a line kept its own: from the project of the
 * vault item that holds the line's key, and from nothing else.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PROJECT_ID } from "../../projects/types.js";
import {
  closePhoneLinesStore,
  getPhoneLine,
  insertPhoneLine,
  phoneLineProjectBackfillDone,
  type PhoneLineRecord,
  setPhoneLinesDbPathForTests,
} from "./line-store.js";
import { backfillPhoneLineProjects } from "./project-backfill.js";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "phone-lines-backfill-"));
  setPhoneLinesDbPathForTests(join(directory, "phone-lines.db"));
});
afterEach(() => {
  closePhoneLinesStore();
  setPhoneLinesDbPathForTests(null);
  rmSync(directory, { recursive: true, force: true });
});

function line(id: string, over: Partial<PhoneLineRecord> = {}): PhoneLineRecord {
  return {
    lineId: id,
    agentId: "main",
    provider: "vapi",
    mode: "brain",
    numbers: [],
    operatorNumbers: [],
    apiKeyId: `ak_${id}`,
    keyPrefix: "ek_abc",
    keyVaultItemId: `item-${id}`,
    webhookSecretVaultItemId: `secret-${id}`,
    legacyPlaintextSecret: false,
    createdAt: 1,
    updatedAt: 1,
    ...over,
  };
}

describe("backfillPhoneLineProjects", () => {
  it("gives a line the project of its key's vault item (found)", () => {
    insertPhoneLine(line("line_a"));
    const read = vi.fn((_itemId: string) => "project-g1");
    const result = backfillPhoneLineProjects({ readItemProjectId: read });
    expect(read).toHaveBeenCalledWith("item-line_a");
    expect(result).toMatchObject({ filled: 1, empty: 0, failed: 0 });
    expect(getPhoneLine("line_a")?.projectId).toBe("project-g1");
    expect(phoneLineProjectBackfillDone()).toBe(true);
  });

  it("leaves a line unset when its item is in no project, in Default, or the line has no key item (empty)", () => {
    insertPhoneLine(line("line_none"));
    insertPhoneLine(line("line_default"));
    insertPhoneLine(line("line_nokey", { keyVaultItemId: undefined }));
    const result = backfillPhoneLineProjects({
      readItemProjectId: (itemId) => (itemId === "item-line_default" ? DEFAULT_PROJECT_ID : undefined),
    });
    expect(result).toMatchObject({ filled: 0, empty: 3, failed: 0 });
    for (const id of ["line_none", "line_default", "line_nokey"]) {
      expect(getPhoneLine(id)).not.toHaveProperty("projectId");
    }
    expect(phoneLineProjectBackfillDone()).toBe(true);
  });

  it("leaves a line unset, and asks again next start, when the read fails", () => {
    insertPhoneLine(line("line_a"));
    insertPhoneLine(line("line_b"));
    const result = backfillPhoneLineProjects({
      readItemProjectId: (itemId) => {
        if (itemId === "item-line_a") {
          throw new Error("vault unreadable");
        }
        return "project-g1";
      },
    });
    expect(result).toMatchObject({ filled: 1, failed: 1 });
    expect(getPhoneLine("line_a")).not.toHaveProperty("projectId");
    expect(getPhoneLine("line_b")?.projectId).toBe("project-g1");
    expect(phoneLineProjectBackfillDone()).toBe(false);

    // Next start: the vault reads, and only the line still unset is filled.
    const again = backfillPhoneLineProjects({ readItemProjectId: () => "project-g1" });
    expect(again).toMatchObject({ filled: 1, failed: 0 });
    expect(getPhoneLine("line_a")?.projectId).toBe("project-g1");
    expect(phoneLineProjectBackfillDone()).toBe(true);
  });

  it("never replaces a project a line already has, and does nothing once done", () => {
    insertPhoneLine(line("line_has", { projectId: "project-own" }));
    backfillPhoneLineProjects({ readItemProjectId: () => "project-other" });
    expect(getPhoneLine("line_has")?.projectId).toBe("project-own");

    insertPhoneLine(line("line_late"));
    const read = vi.fn(() => "project-g1");
    expect(backfillPhoneLineProjects({ readItemProjectId: read })).toMatchObject({ skipped: true });
    expect(read).not.toHaveBeenCalled();
    expect(getPhoneLine("line_late")).not.toHaveProperty("projectId");
  });
});
