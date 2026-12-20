/**
 * `POST /projects/:id/files/skipped` -- telling Fold what we did NOT send.
 *
 * The other half of fold#44, and the half that only matters under the upload
 * model Fold is moving to: where Player One uploads content rather than pointing Fold
 * at a directory, only Player One knows what it left out, and an unreported skip is
 * invisible on both sides. Nothing calls this yet; it is typed and pinned now
 * so the upload work finds a method with the server's rules already in it
 * rather than a 400 discovered in production.
 *
 * Fold's rules, from its own handler: at least one entry, at most a thousand
 * per request, a reason from `REPORTABLE_SKIP_REASONS`, and a relative path
 * that survives `validate_changed_file_path` after backslashes are folded to
 * forward slashes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  FOLD_REPORTABLE_SKIP_REASONS,
  FOLD_REPORTED_SKIPS_PER_REQUEST,
  FoldClient,
  isFoldReportableSkipReason,
} from "../../runtime/src/knowledge/fold-client.js";

type Sent = { url: string; body: unknown };

function stubFetch(sent: Sent[], respond: (body: unknown) => unknown = () => ({ recorded: 1 })) {
  vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    sent.push({ url: String(url), body });
    return {
      ok: true,
      status: 200,
      headers: new Headers({ "content-type": "application/json" }),
      json: async () => respond(body),
      text: async () => JSON.stringify(respond(body)),
    } as unknown as Response;
  });
}

describe("reporting client-side skips to Fold", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("posts the batch to the project's skipped-files route and returns what Fold recorded", async () => {
    const sent: Sent[] = [];
    stubFetch(sent, () => ({ recorded: 2 }));
    const client = new FoldClient("https://fold.example.test", "t");

    const result = await client.reportSkippedFiles("p1", [
      { path: "exports/chatgpt-2026-03.json", size: 40_812_345, reason: "file_too_large" },
      { path: "dumps/raw.sql", reason: "excluded_by_pattern" },
    ]);

    expect(result).toEqual({ recorded: 2 });
    expect(sent).toHaveLength(1);
    expect(sent[0].url).toBe("https://fold.example.test/projects/p1/files/skipped");
    expect(sent[0].body).toEqual({
      files: [
        { path: "exports/chatgpt-2026-03.json", size: 40_812_345, reason: "file_too_large" },
        // No size key at all rather than a null: the server takes an optional
        // u64 and a null is a different claim from silence.
        { path: "dumps/raw.sql", reason: "excluded_by_pattern" },
      ],
    });
  });

  it("folds backslashes to the forward-slash spelling the server stores", async () => {
    const sent: Sent[] = [];
    stubFetch(sent);
    const client = new FoldClient("https://fold.example.test", "t");

    await client.reportSkippedFiles("p1", [{ path: "exports\\march\\chat.json", reason: "file_too_large" }]);

    expect((sent[0].body as { files: Array<{ path: string }> }).files[0].path).toBe("exports/march/chat.json");
  });

  it("refuses a reason Fold does not accept, before the request rather than after a 400", async () => {
    const sent: Sent[] = [];
    stubFetch(sent);
    const client = new FoldClient("https://fold.example.test", "t");

    await expect(
      client.reportSkippedFiles("p1", [{ path: "a.json", reason: "quarantined" as never }]),
    ).rejects.toThrow(/unknown skip reason/iu);
    expect(sent).toHaveLength(0);
  });

  it("refuses an empty path rather than posting a row nothing can be matched to", async () => {
    const sent: Sent[] = [];
    stubFetch(sent);
    const client = new FoldClient("https://fold.example.test", "t");

    await expect(client.reportSkippedFiles("p1", [{ path: "   ", reason: "file_too_large" }])).rejects.toThrow(
      /needs a path/iu,
    );
    expect(sent).toHaveLength(0);
  });

  it("makes no request at all for an empty list, because nothing to report is not an error", async () => {
    const sent: Sent[] = [];
    stubFetch(sent);
    const client = new FoldClient("https://fold.example.test", "t");

    expect(await client.reportSkippedFiles("p1", [])).toEqual({ recorded: 0 });
    expect(sent).toHaveLength(0);
  });

  it("splits a list longer than Fold's cap into requests it will accept, and sums the answers", async () => {
    const sent: Sent[] = [];
    stubFetch(sent, (body) => ({ recorded: (body as { files: unknown[] }).files.length }));
    const client = new FoldClient("https://fold.example.test", "t");
    const files = Array.from({ length: FOLD_REPORTED_SKIPS_PER_REQUEST + 7 }, (_, index) => ({
      path: `dump/part-${index}.bin`,
      reason: "binary_file" as const,
    }));

    const result = await client.reportSkippedFiles("p1", files);

    expect(sent).toHaveLength(2);
    expect((sent[0].body as { files: unknown[] }).files).toHaveLength(FOLD_REPORTED_SKIPS_PER_REQUEST);
    expect((sent[1].body as { files: unknown[] }).files).toHaveLength(7);
    expect(result).toEqual({ recorded: FOLD_REPORTED_SKIPS_PER_REQUEST + 7 });
  });

  it("carries Fold's whole reportable vocabulary, which is wider than the indexer's own markers", () => {
    // The marker set plus the three only a client can report. A reason missing
    // here is a file this runtime would have to drop rather than report.
    expect([...FOLD_REPORTABLE_SKIP_REASONS].toSorted()).toEqual([
      "binary_file",
      "embedding_failed",
      "excluded_by_pattern",
      "file_too_large",
      "index_failed",
      "no_chunks",
      "summary_failed",
      "tiny_file",
      "unreadable",
    ]);
    expect(isFoldReportableSkipReason("summary_failed")).toBe(true);
    expect(isFoldReportableSkipReason("quarantined")).toBe(false);
  });
});
