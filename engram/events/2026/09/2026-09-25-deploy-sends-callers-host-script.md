> Dated evidence, including interim findings. Use the current concepts below for present guidance. Machine-specific identifiers are generalized.

# The deploy sends the caller's build-on-host.sh: now named, and refused when older than the sha's (#842)

Lane `{bm}` for `{a80}`, 2026-09-25. Branch `lane/deploy-script-842`.

## What happened

`scripts/deploy/deploy-remote.sh` pipes `$here/remote/build-on-host.sh` from the CALLER's working tree to the host, whatever sha it deploys. A deploy of `70589e0fe` (which added the #840 stale-ACL sweep) from a checkout at `83527fe7c` ran the older host script: no sweep, no log line, no marker. The #814 memory-limit step showed the same one-deploy lag. Sending the working-tree copy is deliberate (a newer deploy script may redeploy an older sha), so the fix makes it visible rather than switching to the sha's copy.

## The fix

- `check_host_script` in `deploy-remote.sh`, after the log is set up and before ssh: hashes the copy it will send (`git hash-object`) and compares it with `<pinned sha>:scripts/deploy/remote/build-on-host.sh`. Same blob: says so. Different and one of the file's versions in the sha's own history (`git rev-list <sha> -- <path>` fed to `git cat-file --batch-check`): ABORT, naming both blobs, the fix (update the checkout) and the override `PLAYER_ONE_ALLOW_OLD_HOST_SCRIPT=1` (sends it with a warning). Different and not in the sha's history: a newer or uncommitted copy, sent with a line saying so. Not a git checkout, or no pinned sha, or a sha without the file: sent with a line saying so.
- The blob is passed to the host as `PLAYER_ONE_DEPLOY_HOST_SCRIPT_BLOB`, and `build-on-host.sh` prints `build-on-host: host script blob <hash>` right after its transcript line, so the host-side record says which copy ran (`unknown` from a caller older than this).
- Trap kept: the history list is collected into a variable before `grep -q`, because `producer | grep -q` SIGPIPEs the producer and pipefail turns a match into a miss.

## Tests

Deploy harness R1 (same blob: sent, host told the blob), R2 (checkout behind the sha: refused, ssh never called, override named), R3 (override: older copy sent with a warning), R4 (newer copy redeploying an older sha: sent). They build a throwaway repository holding the real `deploy-remote.sh` and two versions of the host script, with an ssh stub; the profile names an `.invalid` host.

## Current retrieval

- an internal note
