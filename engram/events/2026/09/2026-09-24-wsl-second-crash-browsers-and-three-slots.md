> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# WSL died again at 14:25 on 2026-09-24: three test slots plus live-check browsers

**What was running.** All three heavy.sh slots were held by catalogue lanes, including one "full batch" run. Beside them, three verification lanes were checking on dev-host at the same time with headless browsers, one of them with a freshly downloaded Firefox next to Chromium. VS Code's TypeScript servers and a Vite dev server were also resident. WSL had 22 GB then.

**Why the gate did not stop it.** heavy.sh gates only its own runs, and only at start (7 GB available). Three runs that each pass the gate then grow past 4 GB each, and browsers never pass through the gate at all.

**What changed.**
- `.wslconfig` is now 18 GB (it took effect on this restart).
- heavy.sh has two slots, not three (`HEAVY_SLOTS`, default 2).
- Live checks with a browser run one lane at a time, Chromium only, one process, closed straight after. Cross-browser checks go to the operator.

**Damage.** None. No worktree had emptied files this time, and the voice lane's uncommitted work survived. Lanes should still commit work in progress early.

## Current retrieval

- an internal note
