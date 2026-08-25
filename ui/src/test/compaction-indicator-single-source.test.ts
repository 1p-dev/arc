import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * "Compacting the conversation" is drawn from two places -- the live banner
 * above the composer and the durable row in transcript position -- and for a
 * while both showed at once, because each decided for itself whether it was
 * needed.
 *
 * The behaviour of the durable row is covered in system-message-timeline; what
 * cannot be reached from there is the banner, since Thread is far too heavy to
 * render in a unit test. So this pins the structural half instead: both sides
 * read the SAME flag. It is a weaker kind of test and only catches the shape,
 * but the shape is the fix -- the bug was two independent conditions, and
 * anything that reintroduces one here is the same bug again.
 */

const read = (relativePath: string) =>
  readFileSync(resolve(process.cwd(), "src", relativePath), "utf8");

describe("compaction indicator has one source of truth", () => {
  it("draws the banner from the shared flag rather than deciding for itself", () => {
    const thread = read("components/assistant-ui/thread/Thread.tsx");

    expect(thread).toContain("useChatCompactionBannerVisible");
    expect(thread).toContain("{showCompactionBanner && (");
    // The old condition. Thread owned a readOnly prop that could disagree with
    // the provider's, which is exactly how the two indicators fell out of step.
    expect(thread).not.toContain("!readOnly && isCompacting");
  });

  it("gates the durable row on that same flag", () => {
    const systemMessage = read("components/assistant-ui/thread/SystemMessage.tsx");

    expect(systemMessage).toContain("useChatCompactionBannerVisible");
    expect(systemMessage).toContain("compactionBannerVisible");
    // The staleness guard is a separate concern and must survive: a durable
    // running row left behind by a crash still has to be hidden on reload.
    expect(systemMessage).toContain("useChatIsCompacting");
  });

  it("computes the flag once, in the provider, and excludes read-only", () => {
    const provider = read("components/assistant-ui/AgentRuntimeProvider.tsx");

    expect(provider).toContain("useChatCompactionBannerVisible");
    // readOnly belongs here, not at the call sites: it is what lets the
    // durable row take over for a shared or archived transcript.
    expect(provider).toContain("value={isCompacting && !readOnly}");
  });
});
