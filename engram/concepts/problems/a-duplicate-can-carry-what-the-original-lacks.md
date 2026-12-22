# Before deleting a twin, diff what only the twin does

Two implementations of one rule is a defect, and the fix is to keep one. The delete is the dangerous half, because a duplicate is rarely a clean copy: it has been maintained by whoever needed it, and it may carry a capability the original never had. The delete then looks clean right up to the first caller who used that capability, and the caller is usually the one nobody tested.

## The instance

2026-08-22, `config unset`. Three implementations existed; two pruned an emptied parent object and one did not, and the non-pruning one ran first and pre-empted the shared seam that would have done it properly. The obvious fix, and the one the coordinator specified, was to delete the private copy and call the shared implementation.

The private copy was the only implementation that handled numeric path segments and spliced array elements. Deleting it would have silently broken `config unset tools.alsoAllow.0`. The lane found it by writing the array case as a guard test and confirming it passed on today's code **before** touching anything, so the regression was caught either way.

The right order is therefore: teach the survivor what only the twin does, prove it with a test that passes on today's code first, then delete the twin. The end state is the same one rule with one copy; only the sequence changes.

## The distinction that keeps this from over-applying

Reachability decides how much of this applies. The `config unset` duplicate was reachable and some callers genuinely reached it, which is why deleting it broke a live path. A twin with **zero** callers -- proven across static imports, dynamic `import()`/`require()`, SDK subpath exports, package exports, build configs, `dist`, tests and every sibling tree -- cannot carry behaviour anything relies on, and its deletion does not need revisiting on the strength of this note.

What the note still corrects in that case is the evidence used: "nothing was stranded" argued from git history is an argument about how the file got there, not about what calls it. That is safe only once reachability is established as zero. A matching filename is not evidence of a dead twin.

## Computing reachability, which is the step people get wrong

"Is it imported?" cannot answer this. Seed the walk with **production entry points only** -- every non-test file outside the family under examination -- and follow relative import specifiers transitively; whatever the walk reaches is live by construction. Seeding with test files instead reports the whole family as live, because **tests of dead code keep dead code reachable**, and that failure is worth provoking once to see it.

Watch for the module reached only through a **dynamic import inside another file of the same family**. Anyone checking importers one level deep sees only same-family callers and concludes the cluster is dead; a legacy state-directory migration survived exactly there, one hop beyond the module that had already been kept, and dynamic specifiers are the form least likely to be caught by eye. Cross-check the other direction too: list every file outside the dead set that points into it, and account for each one.

## What to do

- **Diff behaviours, not text.** Two functions that look alike differ in the branch nobody reads: numeric segments, empty inputs, a legacy shape, an error path.
- **Write the guard test before the delete**, and confirm it passes on the code as it stands. A test written after the delete pins the new behaviour, not the old one, and cannot tell you what you lost.
- **Enumerate the twin's callers**, and check the arguments they actually pass. `config unset tools.alsoAllow.0` is a real invocation; nothing in the function's signature says so.
- **Expect the survivor to need work.** "Delete the duplicate" that requires no change to the survivor is a claim to check, not a plan to trust.

## The reverse measurement: make the dead thing load-bearing

"This parameter is never read" is hard to prove by reading and easy to prove by wiring. Make the supposedly-inert thing actually matter -- enforce the option, honour the flag, call the function -- and run the suite. What goes red tells you what the thing would have done if anyone had implemented it, which is a different and more useful question than what it does today.

2026-08-22, a vault authorisation option that four call sites passed and the function never read. Enforcing it turned a clean 195-passed suite into 8 failures, six of them pre-existing tests naming documented operator capabilities: sharing across all projects including future ones, proposing cross-project shares, and keeping discovery scoped unless explicitly shared. So the parameter was not debt awaiting implementation -- implementing it would have broken the product. The verdict changed from "tidy this up" to "remove it and never implement it", and the test written afterwards pins what a **reintroduction** would break rather than what the removal changed.

Two disciplines that make it trustworthy: confirm the mutation is actually in the file (grep, not assumption) before running, and revert with `git checkout` and confirm by grep afterwards. And note what this technique replaces: there is no test that fails without such a change, because nothing observable changes -- say that plainly rather than manufacturing a test that proves nothing.

## Related

- [Checks that answer about a subset](checks-that-answer-about-a-subset.md) -- the guard test that passes today is the positive control for a delete.
- Dead code is expensive for the sessions that come after, which is why the twins get removed at all; this note is only about the order of removing them.
