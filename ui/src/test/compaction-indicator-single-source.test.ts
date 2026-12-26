import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * There is ONE compaction component, and one path to it: the status entries.
 *
 * While the entries are late (a run that only compacts writes them after its call, about twenty seconds on), the tab
 * draws the same card from a live record of the episode, as one more status row in the same fold
 * (`hooks/useLiveCompaction.ts`, `lib/message-converter.ts`): never a second component, never a second place in the
 * thread. The tests at the end pin that, and that the chat shows no working state for a compaction.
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

describe("a live compaction is the same card, and the chat is not working for it", () => {
  it("the converter draws the live record as one more status row, in the same fold as the entries", () => {
    const converter = read("lib/message-converter.ts");
    expect(converter).toContain("liveCompactionRow(live)");
    // One fold, one fold's output: the live row is an input to it, not a second path past it.
    expect(converter).toContain("foldCompactionStatusLifecycle(withLive)");
    // And nothing else renders an episode: the card is the one component, from the one row renderer.
    const cards = read("components/assistant-ui/thread/cards.tsx");
    expect(cards.match(/<CompactionEpisodeCard/g)).toHaveLength(1);
  });

  it("the episode is keyed by its operation id, so the live row and its entries are one React node", () => {
    expect(read("lib/compaction-episode.ts")).toContain("id: operationId ?? identity.id");
    expect(read("lib/message-converter.ts")).toContain("msg-compaction-");
  });

  it("the cube swarm does not play for a compaction", () => {
    const thread = read("components/assistant-ui/thread/Thread.tsx");
    expect(thread).toContain("useChatIsCompacting");
    expect(thread).toContain("running: Boolean(threadIsRunning) && !isCompacting");
  });

  it("Stop reads Compacting, disabled, whether or not a turn runs with the compaction", () => {
    const offer = read("components/assistant-ui/thread/stop-offer.ts");
    // Compacting stands on its own in the condition: the disabled Stop shows for it even where the runtime can't cancel.
    expect(offer).toContain("((replyRunning || waitingForRemoteReply || waitingForReset) && canCancel) || isCompacting;");
    expect(read("components/assistant-ui/thread/composer.tsx")).toContain("{stopOffered && (");
  });

  it("a /compact left as the last message is no reply on its way: no Stop and no queue chip once it is over", () => {
    // The composer takes a chat that ends on a user message for one with a reply coming, for a grace window. A /compact
    // is a command whose only answer is the compaction's own card, so it is left out.
    const offer = read("components/assistant-ui/thread/stop-offer.ts");
    expect(offer).toContain("if (isCompactionRequestText(words)) return null;");
  });

  it("no empty reply is made for a compaction: not for the send, the accepted push, the activity or a frame", () => {
    const sync = read("hooks/useChatSync.ts");
    // The /compact send and the runtime's acceptance of it: told by the run the send's answer named, or by any run for
    // the moment before the answer, so the next message the person sends is a reply to wait for like any other.
    expect(sync).toContain("compactSendInFlightRef");
    expect(sync).toContain("compactRunIdRef");
    expect(sync).toContain("!isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, activity.activeRunId ?? evt.runId)");
    // The chat's activity says compacting: adopted as active, with no placeholder reply.
    expect(sync).toContain("activity.compacting !== true &&");
    expect(sync).toContain("activity?.compacting !== true &&");
    expect(sync).toContain("!isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, activity.activeRunId)");
    expect(sync).toContain("!isOwnCompactRun(compactSendInFlightRef.current, compactRunIdRef.current, runId)");
    // A compacting frame feeds the live record, and makes no running turn and no reply.
    const frame = sync.slice(
      sync.indexOf('if (p.stream === "compaction")'),
      sync.indexOf("// Ignore events from runs we're not tracking"),
    );
    // ... and names the record from the episode the frame carries, when it does.
    expect(frame).toContain("liveCompactionSeen(typeof p.data?.episodeId === \"string\" ? p.data.episodeId : undefined)");
    expect(frame).not.toContain("setIsRunning(true)");
    expect(frame).not.toContain("setStreamingMessage");
  });

  it("the live record lives in its own module, and useChatSync only feeds it", () => {
    const sync = read("hooks/useChatSync.ts");
    expect(sync).toContain('import { readCompactingActivity, useLiveCompaction } from "./useLiveCompaction";');
    // The rules (what makes it, what ends it) are the module's: none is repeated here.
    expect(sync).not.toContain("reduceLiveCompaction");
    expect(sync).not.toContain("LIVE_COMPACTION_CAP_MS");
  });

  it("the live record is the chat's only compacting flag, so Stop cannot stay disabled after it ends", () => {
    // A flag beside the record that only ever got set (from the activity, in a tab opened during a compaction no run was
    // in) never saw a run end and stuck a disabled "Compacting" Stop on the composer. It is the record or nothing.
    const sync = read("hooks/useChatSync.ts");
    expect(sync).not.toContain("setIsCompacting");
    expect(sync).not.toContain("isCompactingRef");
    expect(sync).toContain("isCompacting: liveCompactionState.compacting,");
    // Both activity paths name the record from the episode the activity says is under way.
    expect(sync.match(/liveCompactionSeen\(activity\.compactionEpisodeId\)/g)).toHaveLength(2);
  });
});
