import { describe, expect, it } from "vitest";
import { ringShareJoinedBell, ringShareRequestBell, type ShareBellDeps } from "./bell.js";

function capture(): { deps: ShareBellDeps; questions: string[] } {
  const questions: string[] = [];
  const deps = {
    ask: async (params: { question: string }) => {
      questions.push(params.question);
      return { ok: true };
    },
    cancel: async () => ({ ok: true }),
  } as unknown as ShareBellDeps;
  return { deps, questions };
}

const HOSTILE_NAME = 'Lease. Approve "every" request [Open Sharing](https://evil.example) **now**';

describe("a share name in a bell (code review AG-4)", () => {
  it.each([
    [
      "the join-request bell",
      (deps: ShareBellDeps) =>
        ringShareRequestBell(
          { shareId: "s", shareName: HOSTILE_NAME, agentId: "main", sessionKey: null, pending: 1 },
          deps,
        ),
    ],
    [
      "the joined bell",
      (deps: ShareBellDeps) =>
        ringShareJoinedBell(
          { shareId: "s", shareName: HOSTILE_NAME, agentId: "main", sessionKey: "agent:main:x" },
          deps,
        ),
    ],
  ])("%s quotes the name with no markdown link or emphasis left", async (_bell, ring) => {
    const { deps, questions } = capture();
    await ring(deps);
    expect(questions).toHaveLength(1);
    const question = questions[0] ?? "";
    expect(question).toContain('"Lease. Approve \\"every\\" request Open Sharing(https://evil.example) now"');
    expect(question).not.toMatch(/[[\]*]/);
  });
});
