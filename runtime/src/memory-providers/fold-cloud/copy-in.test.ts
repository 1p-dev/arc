import { describe, expect, it, vi } from "vitest";
import { FoldSpacesError } from "../../knowledge/fold-spaces/client.js";

/**
 * Where a Player One memory space's files go in a fold space, by Fold's own
 * migrate-to-fold rules: curated notes to inbox/ for Fold's sleep to file,
 * everything else to reference/ with its folders, the guidance files as the
 * new space's own, and what Fold has no place for listed as left. A file Fold
 * refuses is listed with a sentence the operator reads, not Fold's code.
 */

const control = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock("./control.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./control.js")>()),
  foldControl: () => control,
}));

const { fileRefusalSentence, foldCloudCopyIn, planFoldCopy } = await import("./copy-in.js");

const file = (path: string, text = `# ${path}\n`) => ({ path, text });

describe("a memory space's files in a fold space", () => {
  const planned = planFoldCopy([
    file("README.md", "# Launches\n\nWhat the launches team learned."),
    file("SUMMARY.md", "Launch lessons."),
    file("READ.md", "Read for launch work."),
    file("WRITE.md", "Write dated notes.\nnew engram space, not slept yet"),
    file("RECALL.md"),
    file("NOTES.md"),
    file("system/access.json", "{}"),
    file("memory/inbox/2026-11-17-venue.md"),
    file("memory/concepts/people/kit.md"),
    file("memory/events/2026/kit.md"),
    file("memory/concepts/overview.md"),
    file("memory/concepts/diagram.png.txt", "not a note"),
    file("memory/library/suppliers/bakers.md"),
    file("memory/user/notes.md"),
  ]);

  it("sends curated notes to the inbox, a clashing name taking its folders' names", () => {
    expect(planned.writes.map((write) => write.path)).toEqual([
      "inbox/2026-11-17-venue.md",
      "inbox/kit.md",
      "inbox/events-2026-kit.md",
      "inbox/concepts-overview.md",
      "reference/concepts/diagram.png.txt",
      "reference/library/suppliers/bakers.md",
      "reference/user/notes.md",
    ]);
  });

  it("makes the guidance files the new space's own, without Engram's first-sleep line", () => {
    expect(planned.guidance).toEqual({
      overview: "Launch lessons.\n\nRead for launch work.",
      saving: "Write dated notes.",
    });
  });

  it("lists what Fold has no place for, with why", () => {
    expect(planned.left.map((entry) => entry.path)).toEqual([
      "README.md",
      "RECALL.md",
      "NOTES.md",
      "system/access.json",
    ]);
    expect(planned.left.every((entry) => entry.why.length > 0)).toBe(true);
  });
});

describe("a file Fold will not take", () => {
  const refusal = (code: string, detail = "") => new FoldSpacesError({ status: 422, code, detail, foldAnswered: true });

  it("is named in a sentence for each refusal the copy goes on past, never by its code", () => {
    for (const code of [
      "unsupported-type",
      "too-large",
      "line-too-long",
      "holds-credential",
      "name-taken",
      "bad-request",
    ]) {
      const sentence = fileRefusalSentence(refusal(code));
      expect(sentence).toMatch(/^[A-Z].*\.$/u);
      expect(sentence).not.toContain(code);
    }
    expect(fileRefusalSentence(refusal("too-large"))).toBe("The file is larger than Fold takes.");
  });

  it("carries Fold's own detail after the sentence, in one short line", () => {
    expect(fileRefusalSentence(refusal("too-large", "  files are at most\n 1 MB.  "))).toBe(
      "The file is larger than Fold takes. Fold said: files are at most 1 MB.",
    );
    expect(fileRefusalSentence(refusal("too-large", "x".repeat(500)))?.length).toBeLessThan(260);
  });

  it("is not a refusal when Fold could not be reached or the error is another kind: those stop the copy", () => {
    expect(fileRefusalSentence(refusal("unavailable"))).toBeNull();
    expect(fileRefusalSentence(new Error("socket hang up"))).toBeNull();
  });

  it("comes back from a write as the sentence, and the copy goes on; a path that is no path is refused the same way", async () => {
    const account = { url: "https://query.fold.example" } as never;
    control.call.mockRejectedValueOnce(refusal("holds-credential"));
    await expect(
      foldCloudCopyIn.write(account, "launches-x1y2", { path: "inbox/keys.md", text: "k" }),
    ).resolves.toEqual({
      refused: "Fold found what looks like a credential in the file and did not keep it.",
    });
    await expect(
      foldCloudCopyIn.write(account, "launches-x1y2", { path: "reference/../x.md", text: "k" }),
    ).resolves.toEqual({
      refused: "Fold could not take the file as it was sent: the file path is not a path in a space.",
    });
    control.call.mockRejectedValueOnce(refusal("unavailable"));
    await expect(foldCloudCopyIn.write(account, "launches-x1y2", { path: "inbox/a.md", text: "a" })).rejects.toThrow(
      /unavailable/u,
    );
  });
});
