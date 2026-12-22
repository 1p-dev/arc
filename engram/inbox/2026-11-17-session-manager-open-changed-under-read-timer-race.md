---
date: 2026-11-17
kind: gotcha
tags: [flaky-test, release-battery, runtime-unit, session-manager-open, event-loop, timers]
topic: A test that appends to a file "mid-read" off a wall-clock timer races the reader's own open, and goes red on a starved runner
---

# `session-manager-open` "changed under the read" raced a 15 ms timer

The v4.0.35 release battery's `runtime-unit 1/4` was red on one test: `session-manager-open.test.ts > falls back rather than answer from a file that changed under the read` (`expected 'preloaded' to be 'whole-file:file_changed_under_read'`). Every other file in the lane passed. The loader is right and 4.0.35 is fine; the test was the race. Fixed on main in the commit that adds this note, with no product change.

- **What the old test did:** started `openSessionManagerOffLoop` and, in parallel, `await idle(15)` then `appendFileSync`. It assumed the append lands after the loader's first `stat` and before its last.
- **Why it flaked:** a timer fires in the timers phase, which runs before the poll phase that delivers the loader's `fs.open` and first `stat`. If the process is starved for 15 ms or more between starting the loader and its first callback (the CI runner was running nine sub-lanes; the parity case in the same file took 4.6 s and the control block read 1013 ms), the append lands before the loader's `before` stat. The file is then whole when the read begins, nothing changes under it, and the loader correctly answers `preloaded`, including the late entry.
- **Proof:** the old test with a 60 ms synchronous stall between the call and its `await` fails on runner-a three runs in three with the identical assertion. Twelve busy loops beside the old test did not reproduce it in six runs, so the starvation has to land in that one window; the stall puts it there.
- **The fix:** the append now happens on the loader's second `FileHandle.read` (a `vi.spyOn(fsPromises, "open")` that wraps `read` on the one path), which on a 48 MB fixture with 1 MB chunks is always between the loader's two `stat`s, however slow the box is. The same 60 ms stall leaves it green.
- **The rule:** a test that needs a write to land "during" an async read must hang the write off the read's own progress (a wrapped handle or a hook), never off a timer that races the code under test. `readTranscriptLinesOffLoop` (`transcript-line-stream.ts`) compares size and mtime between its first and last `stat`, so any other test for it can use the same wrapper.
