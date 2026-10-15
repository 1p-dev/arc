import path from "node:path";
import { describe, expect, it } from "vitest";
import { withTempHome } from "./helpers/temp-home.ts";

/**
 * A test that vitest gave up on does not stop running (old tracker #693).
 *
 * `testTimeout` rejects the test's promise; it does not cancel the async
 * function behind it. So an abandoned `withTempHome` call finishes whenever its
 * body finishes, and its `finally` then restores HOME and PLAYER_ONE_STATE_DIR -- by
 * which time vitest has started the NEXT test, which set its own temp home and
 * is midway through reading a file inside it.
 *
 * That is what run 33784096559's auto-reply lane recorded, in this exact order:
 *
 *   FAIL status.test.ts:916 "prefers cached prompt tokens ..."  Test timed out in 120000ms
 *   FAIL status.test.ts:952 "reads transcript usage for non-default agents"
 *        expected '... Context: 3/32k (0%) ... updated 20700d ago' to contain 'Context: 1.0k/32k'
 *
 * Three tokens and an epoch timestamp are the test's own `sessionEntry`
 * fallback: the transcript it had just written was not found, because the
 * neighbour's unwinding had pointed the reader back at the real home. The
 * shared-root theory in the issue was already disconfirmed -- the fixture and
 * the resolver agree on `.1p` in every constructible state -- and this is
 * the mechanism that was left.
 *
 * The race is reproduced here without a two-minute timeout: an abandoned frame
 * is simply one whose body is still pending when the next one starts.
 */
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("withTempHome and an abandoned frame", () => {
  it("a frame that unwinds late does not move the home out from under the live test", async () => {
    let releaseAbandoned: (() => void) | undefined;
    // Signalled from INSIDE the abandoned body, so the race is arranged by a
    // handshake rather than by a sleep long enough to hope.
    let markInstalled: (() => void) | undefined;
    const abandonedInstalled = new Promise<void>((resolve) => {
      markInstalled = resolve;
    });
    const abandoned = withTempHome(
      async () => {
        markInstalled?.();
        await new Promise<void>((resolve) => {
          releaseAbandoned = resolve;
        });
      },
      { prefix: "player-one-abandoned-" },
    );
    // The abandoned frame has installed its home, which is the state a test is
    // in when vitest gives up on it.
    await abandonedInstalled;
    expect(releaseAbandoned).toBeDefined();

    const observed = await withTempHome(
      async (home) => {
        // vitest has moved on; the neighbour's body now finishes and its
        // `finally` runs while this test is between two reads.
        releaseAbandoned?.();
        await delay(25);
        return { home, home_env: process.env.HOME, stateDir: process.env.PLAYER_ONE_STATE_DIR };
      },
      { prefix: "player-one-live-" },
    );
    await abandoned;

    // The live test's own home, not the one restored by a frame nobody was
    // waiting for. Without the guard this reads the real HOME, and every
    // fixture written under `observed.home` is invisible to the code under
    // test -- which reports its caller's fallback and looks like a defect.
    expect(observed.home_env).toBe(observed.home);
    expect(observed.stateDir).toBe(path.join(observed.home, ".1p"));
  });

  it("still restores the real environment once the last frame unwinds", async () => {
    // The control: the guard must not turn "do not clobber a live test" into
    // "never restore anything", which would leak a deleted temp home into
    // every suite that runs afterwards.
    const before = { home: process.env.HOME, stateDir: process.env.PLAYER_ONE_STATE_DIR };
    await withTempHome(
      async (home) => {
        expect(process.env.HOME).toBe(home);
      },
      { prefix: "player-one-restore-" },
    );
    expect(process.env.HOME).toBe(before.home);
    expect(process.env.PLAYER_ONE_STATE_DIR).toBe(before.stateDir);
  });

  it("hands the home back to the outer frame when a nested one unwinds", async () => {
    // Nesting and abandonment unwind through the same code, so the case that
    // is not the bug is pinned beside the one that is.
    await withTempHome(
      async (outer) => {
        await withTempHome(
          async (inner) => {
            expect(process.env.HOME).toBe(inner);
          },
          { prefix: "player-one-nested-inner-" },
        );
        expect(process.env.HOME).toBe(outer);
        expect(process.env.PLAYER_ONE_STATE_DIR).toBe(path.join(outer, ".1p"));
      },
      { prefix: "player-one-nested-outer-" },
    );
  });
});
