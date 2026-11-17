import { describe, expect, it } from "vitest";
import type { CopyProgress, MemoryAccountsAnswer } from "@/gateway/memoryAccountsApi";
import { copyPartial, copyPillText, copyProviderName, copyStatusLine, copyTone, filesCount } from "@/lib/memory-copy";

/**
 * What a Memory Space's page says about its latest copy (memory-space-providers, section 07): the provider the Copy to
 * button is named for, read from what the runtime says takes a copy, and the status pill's words, counting the files a
 * copy that picked up found already there.
 */

const TAKES = { serves: ["notes"], hitOpens: "file-lines", dateFilter: false, sleep: "provider", sharesWith: [], copiesOut: false, copiesIn: true, meters: [] } as const;
const GIVES = { ...TAKES, copiesOut: true, copiesIn: false };

function answer(over: Partial<MemoryAccountsAnswer>): MemoryAccountsAnswer {
  return { accounts: [], providers: [], memories: [], ...over } as MemoryAccountsAnswer;
}

function copy(over: Partial<CopyProgress>): CopyProgress {
  return { id: "c-1", space: "recipes", account: "acct-1", state: "running", sent: 0, skipped: 0, received: 0, total: 12, refused: [], left: [], startedAt: 1, ...over };
}

describe("the provider Copy to is named for", () => {
  it("is an added account's that takes a copy, else one the runtime offers, and none when nothing takes one", () => {
    const own = { id: "own", own: true, providerName: "Fold Community", declares: GIVES };
    const fold = { id: "acct-1", own: false, providerName: "Fold", declares: TAKES };
    expect(copyProviderName(answer({ accounts: [own, fold] as never }))).toBe("Fold");
    expect(copyProviderName(answer({ accounts: [own] as never, providers: [{ id: "fold-cloud", name: "Fold", declares: TAKES }] as never }))).toBe("Fold");
    expect(copyProviderName(answer({ accounts: [own] as never, providers: [{ id: "x", name: "Other", declares: GIVES }] as never }))).toBeUndefined();
    expect(copyProviderName(undefined)).toBeUndefined();
  });
});

describe("the status pill's words", () => {
  it("counts what a running copy has dealt with, the files already there among them", () => {
    const picking = copy({ sent: 3, skipped: 5, refused: [{ path: "inbox/keys.md", why: "Fold found what looks like a credential in the file and did not keep it." }] });
    expect(copyPillText(picking, "Fold")).toBe("Copying to Fold: 9 of 12");
    expect(copyStatusLine(picking, "Fold")).toBe("3 of 12 files sent to Fold, 5 already there, 1 refused.");
    expect(copyTone(picking)).toBe("info");
    expect(copyPillText(copy({ total: 0 }), "Fold")).toBe("Copying to Fold");
  });

  it("says done, and warns when the provider holds fewer files than there were", () => {
    const done = copy({ state: "done", sent: 12, received: 12 });
    expect(copyPillText(done, "Fold")).toBe("Copied to Fold");
    expect(copyTone(done)).toBe("success");
    const partial = copy({ state: "done", sent: 12, received: 10 });
    expect(copyPartial(partial)).toBe(true);
    expect(copyPillText(partial, "Fold")).toBe("Copied to Fold, some files missing");
    expect(copyTone(partial)).toBe("warning");
  });

  it("says a copy stopped or was interrupted, and that main picks it up from Copy to", () => {
    const failed = copy({ state: "failed", sent: 7, error: "Fold refused the token." });
    expect(copyPillText(failed, "Fold")).toBe("Copy to Fold stopped");
    expect(copyStatusLine(failed, "Fold")).toBe("Fold refused the token. 7 of 12 files were sent. Ask main to pick it up: Copy to Fold opens a chat.");
    const cut = copy({ state: "interrupted", sent: 7, skipped: 2 });
    expect(copyPillText(cut, "Fold")).toBe("Copy to Fold interrupted");
    expect(copyStatusLine(cut, "Fold")).toContain("after 7 of 12 files, 2 already there");
    expect(copyTone(cut)).toBe("warning");
  });

  it("counts one file and many", () => {
    expect(filesCount(1)).toBe("1 file");
    expect(filesCount(1200)).toBe(`${(1200).toLocaleString()} files`);
  });
});
