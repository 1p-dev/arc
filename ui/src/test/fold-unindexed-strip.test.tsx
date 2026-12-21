/** @vitest-environment jsdom */

/**
 * The warning strip that says which files Fold could not index.
 *
 * Two behaviours matter more than the markup. It must be QUIET when the only
 * thing Fold skipped is benign -- a standing amber bar about two files too
 * small to chunk is how a warning surface stops being read. And on a Fold that
 * cannot list the files (every server in the fleet on 2026-09-12) it must show
 * the count and say WHY there is no list, rather than rendering an empty list
 * that reads as "nothing to see".
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  retryUnindexed: vi.fn(async () => ({
    runtime_id: "rt-1",
    mode: "files" as const,
    job_id: "job-1",
    message: "2 changed, 0 removed",
    paths: ["a.json", "b.json"],
    rejected: [],
  })),
  openWithPrompt: vi.fn(),
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ status: "connected", request: vi.fn(), on: vi.fn(() => () => {}) }),
}));

vi.mock("@/site-assist/SiteAssistContext", () => ({
  useSiteAssist: () => ({ openWithPrompt: state.openWithPrompt }),
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const { FoldUnindexedStrip, foldPrepareFilesPrompt } = await import(
  "@/components/fold/FoldUnindexedStrip"
);
const foldApi = await import("@/gateway/foldApi");
vi.spyOn(foldApi, "useFoldApi").mockReturnValue({
  retryUnindexed: state.retryUnindexed,
} as unknown as ReturnType<typeof foldApi.useFoldApi>);

type Block = Parameters<typeof FoldUnindexedStrip>[0]["block"];
type BlockFile = NonNullable<Block>["files"][number];

function file(overrides: Partial<BlockFile> & { path: string }): BlockFile {
  return {
    size: 40_000_000,
    reason: "file_too_large",
    failure_stage: null,
    transient: false,
    origin: "indexer",
    last_attempt: null,
    job_id: null,
    ...overrides,
  };
}

function block(overrides: Partial<NonNullable<Block>> = {}): NonNullable<Block> {
  return {
    seen: 740,
    indexed: 722,
    skipped: 18,
    failed: 0,
    byReason: { file_too_large: 18 },
    byReasonComplete: true,
    byStage: {},
    unaccounted: 0,
    actionable: 18,
    retrying: 0,
    notSent: 0,
    files: Array.from({ length: 18 }, (_, index) => file({ path: `exports/chat-${index}.json` })),
    filesTotal: 18,
    hasMore: false,
    verdict: "degraded",
    source: "health_report",
    summary: "18 files not indexed in train-the-brain: 18 over the size limit.",
    retryingSummary: null,
    checkedAt: "2026-09-12T09:00:00Z",
    ...overrides,
  };
}

describe("the unindexed warning strip", () => {
  it("shows the sentence, the reasons and both actions", () => {
    render(<FoldUnindexedStrip block={block()} projectName="train-the-brain" runtimeId="rt-1" />);

    expect(screen.getByText("18 files not indexed in train-the-brain: 18 over the size limit.")).toBeTruthy();
    expect(screen.getByText("over the size limit")).toBeTruthy();
    expect(screen.getByRole("button", { name: /Retry/u })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Ask the agent to prepare them/u })).toBeTruthy();
  });

  it("stays quiet when nothing is actionable", () => {
    const { container } = render(
      <FoldUnindexedStrip
        block={block({
          actionable: 0,
          byReason: { tiny_file: 2, binary_file: 3 },
          files: [],
          summary: "Everything Fold can index in notes is indexed.",
        })}
        projectName="notes"
        runtimeId="rt-1"
      />,
    );

    expect(container.querySelector('[data-testid="fold-unindexed-strip"]')).toBeNull();
  });

  it("renders nothing at all when no sweep has covered this source", () => {
    const { container } = render(<FoldUnindexedStrip block={null} projectName="notes" runtimeId="rt-1" />);
    expect(container.firstChild).toBeNull();
  });

  it("keeps benign skips visible in the breakdown without letting them raise the strip", () => {
    render(
      <FoldUnindexedStrip
        block={block({ byReason: { file_too_large: 18, tiny_file: 2 } })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );

    expect(screen.getByText(/2 too small to index \(fine\)/u)).toBeTruthy();
  });

  it("expands the file list a page at a time, without asking the server for anything", () => {
    render(<FoldUnindexedStrip block={block()} projectName="train-the-brain" runtimeId="rt-1" />);

    fireEvent.click(screen.getByRole("button", { name: /Show the files \(18\)/u }));
    expect(screen.getByText("exports/chat-0.json")).toBeTruthy();
    expect(screen.queryByText("exports/chat-12.json")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Show 8 more/u }));
    expect(screen.getByText("exports/chat-12.json")).toBeTruthy();
  });

  it("says why there is no file list on a Fold that cannot produce one", () => {
    render(
      <FoldUnindexedStrip
        block={block({
          source: "stats_status",
          files: [],
          filesTotal: null,
          byReason: { tiny_file: 2, binary_file: 3 },
          unaccounted: 18,
          summary: "18 files not indexed in train-the-brain: 18 Fold saw but did not index or report.",
        })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );

    expect(screen.getByText(/cannot list the files yet, so these are counts only/u)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Show the files/u })).toBeNull();
  });

  it("retries exactly the actionable files, never the benign ones", async () => {
    render(
      <FoldUnindexedStrip
        block={block({
          files: [
            file({ path: "a.json" }),
            file({ path: "tiny.md", size: 3, reason: "tiny_file" }),
            file({
              path: "notes/secret.md",
              size: 420,
              reason: "unreadable",
              failure_stage: null,
              error: "Failed to open notes/secret.md: Permission denied (os error 13)",
              transient: false,
              last_attempt: "2026-12-20T11:30:00Z",
              job_id: "<job-id>",
              origin: "indexer",
            }),
          ],
        })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Retry/u }));

    await waitFor(() => {
      expect(state.retryUnindexed).toHaveBeenCalledWith({ runtime_id: "rt-1", paths: ["a.json"] });
    });
  });

  it("gives the files Fold is retrying their own line, and keeps them out of the list and the Retry", async () => {
    render(
      <FoldUnindexedStrip
        block={block({
          actionable: 1,
          retrying: 2,
          byReason: { file_too_large: 1, index_failed: 2 },
          files: [
            file({ path: "a.json" }),
            file({ path: "x.md", size: 900, reason: "index_failed", failure_stage: "summary", transient: true }),
            file({ path: "y.md", size: 800, reason: "index_failed", failure_stage: "summary", transient: true }),
          ],
          filesTotal: 3,
          summary: "1 file not indexed in train-the-brain: 1 over the size limit.",
          retryingSummary: "Fold is retrying 2 files in train-the-brain; nothing to do.",
        })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );

    expect(screen.getByTestId("fold-unindexed-retrying").textContent).toBe(
      "Fold is retrying 2 files in train-the-brain; nothing to do.",
    );
    fireEvent.click(screen.getByRole("button", { name: /Show the files \(1\)/u }));
    expect(screen.getByText("a.json")).toBeTruthy();
    expect(screen.queryByText("x.md")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Retry/u }));
    await waitFor(() => {
      expect(state.retryUnindexed).toHaveBeenCalledWith({ runtime_id: "rt-1", paths: ["a.json"] });
    });
  });

  it("stays quiet when the only thing outstanding is a file Fold is already retrying", () => {
    const { container } = render(
      <FoldUnindexedStrip
        block={block({
          actionable: 0,
          retrying: 2,
          byReason: { index_failed: 2 },
          files: [file({ path: "x.md", reason: "index_failed", transient: true })],
          summary: "Everything Fold can index in notes is indexed.",
          retryingSummary: "Fold is retrying 2 files in notes; nothing to do.",
        })}
        projectName="notes"
        runtimeId="rt-1"
      />,
    );

    // Amber for something the system is already handling is how a warning
    // surface stops being read. The count still reaches the agent through
    // fold_status and the RPC payload.
    expect(container.querySelector('[data-testid="fold-unindexed-strip"]')).toBeNull();
  });

  it("says a file this instance never sent was not sent, rather than that Fold skipped it", () => {
    render(
      <FoldUnindexedStrip
        block={block({
          actionable: 1,
          notSent: 1,
          byReason: { summary_failed: 1 },
          files: [file({ path: "uploads/large-file.pdf", reason: "summary_failed", origin: "client" })],
          filesTotal: 1,
          summary: "1 file not indexed in train-the-brain: 1 that failed to summarise.",
        })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Show the files \(1\)/u }));
    expect(screen.getByText("not sent (failed to summarise)")).toBeTruthy();
  });

  it("hides Retry when there is no index to act on", () => {
    render(<FoldUnindexedStrip block={block()} projectName="train-the-brain" runtimeId={null} />);
    expect(screen.queryByRole("button", { name: /Retry/u })).toBeNull();
    expect(screen.getByRole("button", { name: /Ask the agent/u })).toBeTruthy();
  });

  it("says a retry is already queued rather than showing an unchanged count with no explanation", () => {
    render(
      <FoldUnindexedStrip
        block={block({ retryQueued: { jobId: "job-1", at: "2026-09-12T09:05:00Z", files: 18 } })}
        projectName="train-the-brain"
        runtimeId="rt-1"
      />,
    );
    expect(screen.getByText(/A retry is already queued/u)).toBeTruthy();
  });
});

describe("the prefilled message for the agent", () => {
  it("names the source, the files and their reasons, and asks for the cost first", () => {
    const prompt = foldPrepareFilesPrompt({ projectName: "train-the-brain", block: block() });

    expect(prompt).toContain('"train-the-brain"');
    expect(prompt).toContain("exports/chat-0.json (38 MB) — over the size limit");
    expect(prompt).toContain("Show me the cost before sending anything large.");
  });

  it("tells the agent which files this instance never sent", () => {
    const prompt = foldPrepareFilesPrompt({
      projectName: "train-the-brain",
      block: block({
        actionable: 1,
        byReason: { summary_failed: 1 },
        files: [file({ path: "uploads/large-file.pdf", size: 12_000_000, reason: "summary_failed", origin: "client" })],
        filesTotal: 1,
      }),
    });

    expect(prompt).toContain("uploads/large-file.pdf (11 MB) — not sent (failed to summarise)");
  });

  it("leaves out the files Fold is already retrying", () => {
    const prompt = foldPrepareFilesPrompt({
      projectName: "train-the-brain",
      block: block({
        actionable: 1,
        retrying: 1,
        files: [file({ path: "a.json" }), file({ path: "x.md", reason: "index_failed", transient: true })],
        filesTotal: 2,
      }),
    });

    expect(prompt).toContain("a.json");
    expect(prompt).not.toContain("x.md");
  });

  it("tells the agent to go looking when this Fold cannot list the files", () => {
    const prompt = foldPrepareFilesPrompt({
      projectName: "train-the-brain",
      block: block({ source: "stats_status", files: [], filesTotal: null }),
    });

    expect(prompt).toContain("cannot list the files yet");
  });

  it("caps the list instead of pasting hundreds of paths into a chat", () => {
    const many = Array.from({ length: 60 }, (_, index) => file({ path: `big-${index}.json` }));
    const prompt = foldPrepareFilesPrompt({
      projectName: "corpus",
      block: block({ files: many, actionable: 60, filesTotal: 60, byReason: { file_too_large: 60 } }),
    });

    expect(prompt).toContain("big-19.json");
    expect(prompt).not.toContain("big-20.json");
    expect(prompt).toContain("...and 40 more");
  });
});
