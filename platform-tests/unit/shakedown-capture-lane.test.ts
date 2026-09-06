/**
 * The shakedown's team-chat lane judges attribution on the PROVIDER COPY.
 *
 * A transcript is what the runtime stored; the header the team-chat annotator
 * adds lives only in the payload handed to the provider, so a lane that reads
 * the transcript is reading the wrong copy and passes for the wrong reason.
 * The 0.3.194 tenant run took that reading (17 capture files, 490 messages)
 * and it is the operator's standing rule: a shakedown that judges what the
 * model received captures the model's copy.
 *
 * The skill is prose and prose erodes, so these pin the instructions that make
 * the reading happen at all -- the flag, the two read methods, the four
 * assertions, and the cleanup that takes the captures off the box again. A
 * later edit that drops one fails here rather than silently shipping a lane
 * that cannot see what it claims to judge.
 *
 * Matching is whitespace-tolerant on purpose: these assert the names and the
 * instructions, not the line breaks a reflow would move.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const skill = readFileSync(
  join(__dirname, "../../runtime/assets/skills/shakedown/SKILL.md"),
  "utf-8",
);

const flat = (text: string): string => text.replace(/\s+/g, " ");

function section(heading: string): string {
  const start = skill.indexOf(heading);
  expect(start, `missing section: ${heading}`).toBeGreaterThan(-1);
  const rest = skill.slice(start + heading.length);
  const end = rest.search(/\n#{2,3} /);
  return end === -1 ? rest : rest.slice(0, end);
}

const frontmatter = skill.slice(0, skill.indexOf("\n---", 4));
const teamChatRow = flat(/^\| 2 \| \*\*Team chat\*\*.*$/m.exec(skill)?.[0] ?? "");
const capture = flat(section("### What the model was actually handed"));
const cleanup = flat(section("### Cleanup"));

describe("shakedown: the team-chat lane captures the model's copy", () => {
  it("sends the lane at the provider copy rather than the transcript", () => {
    expect(teamChatRow).toContain("provider copy");
    expect(teamChatRow).toContain("never the transcript");
    expect(teamChatRow).toContain("before its first turn");
    expect(teamChatRow).toContain("What the model was actually handed");
  });

  it("makes the capture the team-chat lane's standing instrument", () => {
    expect(capture).toContain("Team chat runs with the capture on");
    expect(capture).toContain("`sessions.patch { key, captureModelCopy: true }`");
    expect(capture).toContain("`sessions.modelCopy.list { key }`");
    expect(capture).toContain("`sessions.modelCopy.read { key, file }`");
  });

  it("flags the receiver before its first turn, and says why that ordering matters", () => {
    expect(capture).toContain("Flag each receiver **before its first turn**");
    expect(capture).toContain("creates the entry for a key that does not exist yet");
    expect(capture).toContain('teammate({ action: "send" })');
    expect(capture).toContain("reply-time record");
    expect(capture).toContain("same minute as the run input");
  });

  it("routes the owner-only reading through the operator proxy", () => {
    expect(capture).toContain("`operator.admin`");
    expect(capture).toContain("operator proxy");
  });

  it("carries all four assertions, as their own rows in the report", () => {
    expect(capture).toContain("each of them its own row in the report");
    expect(capture).toContain("exactly once per delivery");
    expect(capture).toContain("only on the message carrying the teammate's own words");
    expect(capture).toContain(
      "the reply-time record that closes the payload carries **no header**",
    );
    expect(capture).toContain("no message is the header alone");
    expect(capture).toContain("zero secret-shaped strings");

    const bullets = section("### What the model was actually handed")
      .split("\n")
      .filter((line) => line.startsWith("- "));
    expect(bullets, "the four assertions are four bullets; one was added or dropped").toHaveLength(
      4,
    );
  });

  it("takes the flag and the captures off the instance in cleanup", () => {
    expect(cleanup).toContain("Switch `captureModelCopy` back off");
    expect(cleanup).toContain("`capturing: false`");
    expect(cleanup).toContain("remove the run's `model-copy` directories");
  });
});

describe("shakedown: the deterministic receiver for the team-chat lane", () => {
  it("names the harness, the pin, the pause and the two read methods", () => {
    expect(capture).toContain("`easy-test-harness`");
    expect(capture).toContain("easy-test-harness/chat-128k");
    expect(capture).toContain("mid-turn pause");
    expect(capture).toContain("`sessions.harnessRequests.list { key }`");
    expect(capture).toContain("`sessions.harnessRequests.read { key, id }`");
    expect(capture).toContain("EASY_TEST_HARNESS_PROVIDER=1");
    expect(capture).toContain("posted from the runtime host");
  });

  it("says plainly that this is the one deliberate exception to the harness-agent rule", () => {
    // The lane table forbids dispatching a probe to a harness agent, and that
    // rule is right everywhere else; an exception with no reason attached is
    // how the rule gets read as optional.
    expect(flat(skill)).toContain("Never dispatch a probe to a test-harness agent");
    expect(capture).toContain("the one place a probe is pointed at a harness agent on purpose");
    expect(capture).toContain("the instrument here, not the subject");
    // And the fallback, so an instance without the harness still runs the lane.
    expect(capture).toContain("Where the harness is not enabled, run the lane as written above with a real model");
  });
});

describe("shakedown: the run's memory prompts are off by default", () => {
  it("declares the frontmatter switch", () => {
    expect(flat(frontmatter)).toContain("memoryPrompts: false");
  });

  it("opens every driver, RPC-driven ones included, by loading no-notes", () => {
    const envelope = flat(section("## Safety envelope"));
    expect(envelope).toContain("That switch is the default and not an option");
    expect(envelope).toContain("the message that starts a driver opens by loading `no-notes`");
    expect(envelope).toContain("a run driven from outside over RPC opens the same way");
  });
});

/**
 * The concurrency burst is the one probe in the run whose INSTRUMENT can end
 * the instance. On 2026-09-06 six in-pod `easy gateway call` processes took
 * ai.host.example.com from 1.5 GiB to 4.2 GiB inside forty-five seconds and the
 * kubelet evicted the pod for node memory pressure. Each of those processes
 * peaks at 400 to 430 MiB on its own and six at once at 2.6 GiB, measured, so
 * the container spends more on the driver than on the six turns being measured.
 * The instruction that keeps that from happening again is one paragraph of
 * prose, and prose erodes; this pins it.
 */
describe("shakedown: a concurrent burst is driven from one process", () => {
  const dispatch = flat(section("## Step 5 -- Dispatch, and believe only the evidence"));

  it("names the rule and forbids driving the burst from inside the pod", () => {
    expect(dispatch).toContain("Fire a concurrent burst from ONE process, and never from inside the pod");
  });

  it("carries the measured cost, which is the reason", () => {
    expect(dispatch).toContain("400 to 430 MiB of peak RSS");
    expect(dispatch).toContain("six at once peak at 2.6 GiB");
    expect(dispatch).toContain("gateway container's own cgroup");
  });

  it("names the eviction it has already caused", () => {
    expect(dispatch).toContain("1.5 GiB to 4.2 GiB in forty-five seconds");
    expect(dispatch).toContain("evicted the pod for node memory pressure");
  });

  it("gives the two routes that replace it", () => {
    expect(dispatch).toContain("a single client holding one socket");
    expect(dispatch).toContain("a driver outside the instance");
  });
});
