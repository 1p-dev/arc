> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# A WSL crash leaves empty files and empty git objects behind

2026-09-25: WSL went down at 05:02 and came back at 08:06 (about three hours lost; no out-of-memory kill in the journal, so the cause is unknown). Nothing was lost from GitHub, but the local disk kept whatever had not been flushed:

- Three loose objects written by the last merge before the crash were empty (`error: object file .git/objects/… is empty`, `fatal: bad object HEAD`). Fix: delete only the empty object files newer than the crash window, remove the empty `.git/FETCH_HEAD`, then `git fetch origin` and `git fsck --connectivity-only`.
- Files written by the last checkout or fast-forward were truncated to 0 bytes and showed as modified with every line deleted: 6 in the main clone and 89 in the landing worktree. Fix: confirm every modified file is empty (nothing non-empty among `git diff --name-only`), then `git checkout -- <files>`.

After any crash, check every worktree for both before doing git work: `git log -1` in each, and a scan for tracked files that are modified and empty. /tmp is wiped too, so scratch scripts and heavy.sh's slot history go with it.

## Current retrieval

- an internal note
