import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * There is ONE compaction component, and it is the durable-entry one.
 *
 * Until 2026-09-16 there were three: a "Compaction requested" pill matched off
 * the text of a `/compact` message, a live banner Thread drew for itself, and
 * the durable row. Each owned one moment of a compaction, none could say who
 * asked or what came of it, and keeping them in step needed a rule about which
 * one won. The rule is gone because the other two are gone.
 *
 * Structural, because Thread is far too heavy to render in a unit test, and
 * structural is enough: what this catches is a second compaction surface
 * reappearing anywhere, which is the bug in every form it has taken.
 */

const read = (relativePath: string) => readFileSync(resolve(process.cwd(), "src", relativePath), "utf8");

describe("compaction has one component", () => {
  it("Thread draws no compaction indicator of its own", () => {
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(thread).not.toContain("CompactionRunningIndicator");
    expect(thread).not.toContain("showCompactionBanner");
    expect(thread).not.toContain("useChatCompactionBannerVisible");
  });

  it("the durable entry is what renders the episode", () => {
    const systemMessage = read("components/assistant-ui/thread/SystemMessage.tsx");
    expect(systemMessage).toContain("compactionEpisode");
    // The staleness guard must survive: an episode left unclosed by a crash
    // still has to stand down on reload rather than claim a live compaction.
    expect(systemMessage).toContain("useChatIsCompacting");
    // And it no longer stands down for a banner, because there is not one.
    expect(systemMessage).not.toContain("compactionBannerVisible");

    const cards = read("components/assistant-ui/thread/cards.tsx");
    expect(cards).toContain("CompactionEpisodeCard");
  });

  it("the /compact echo renders nothing rather than a second claim", () => {
    const userMessage = read("components/assistant-ui/thread/UserMessage.tsx");
    expect(userMessage).toContain("isCompactionRequestText");
    expect(userMessage).not.toContain("CompactionRequestedIndicator");
  });

  it("the progress line stands down while a compaction runs", () => {
    // The thinker ran right through a compaction because the run never ends --
    // it pauses at a safe seam and resumes -- so "Working on it" sat beside the
    // compaction pill. Decided on the runtime's flag, never on message text.
    const assistantMessage = read("components/assistant-ui/thread/AssistantMessage.tsx");
    expect(assistantMessage).toContain("useChatIsCompacting");
    expect(assistantMessage).toContain("!isCompacting");
  });
});
