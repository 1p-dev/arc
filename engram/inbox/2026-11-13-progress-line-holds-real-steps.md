# Progress line: real steps hold 2.5 to 3 s (2026-11-13)

Operator: the line said "Thinking" almost all the time because commands came and went in a blink (each step held 500 ms to 1.05 s, 2026-09-04 and 2026-09-06 rulings).

- All timing rules are now in `ui/src/lib/progress-queue.ts`: a real step holds 2.5 s (short label) to 3 s (long label); the Thinking, Writing and interrupted tails hold 500 ms and never block a step.
- Queue rules (Frank's refinement, same day): three real steps waiting make a queue long and every step then holds 500 ms; Thinking steps (the tails and the model's own thoughts) never count towards that, are skipped first in a long queue, and hold 500 ms themselves; real steps beyond a queue of 4 are dropped oldest first (the log keeps them); a real step over 5 s since it arrived is shown next, never a Thinking one. All constants live in `progress-queue.ts`; the controller records each step's arrival time.
- Thinking now shows only once a step has had its hold with nothing newer, or when the run really has only thoughts.
- Tests: `ui/src/test/progress-line.test.tsx`, "a step stays on the line before Thinking".
