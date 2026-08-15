#!/bin/sh
# Behavioural harness for the tool-ownership reclaim in start.sh (issue #300).
#
# WHY THIS EXISTS, AND WHY IT IS NOT A VITEST FILE
# The reclaim decides what to repair by file OWNER, so exercising it needs files
# owned by root, by a sandbox principal (uid >= 20000) and by the vault broker.
# Creating those needs root, which CI and a normal dev box do not have, so the
# vitest guard in easyclaw/src/start-sh-tools-ownership.test.ts can only assert the
# SHAPE of the script. This harness asserts the BEHAVIOUR. It earned its place
# immediately: it caught a bug where IFS was left set to newline across the repair
# loop, which stopped $WRONG_OWNED_UIDS from word-splitting and made find reject the
# whole predicate as a path, so every repair silently failed.
#
# It extracts the real functions from start.sh rather than copying them, so it
# cannot drift from the code it is testing.
#
# HOW TO RUN -- needs root, on a throwaway host or container. Everything happens in
# a mktemp dir that is removed on exit; it never touches a real tools tree.
#
#   ssh <host> 'sudo sh -s' < deploy/start-sh-ownership-harness.sh
#
# Exits 0 when every assertion passes, 1 otherwise.

set -u

[ "$(id -u)" = 0 ] || { echo "FATAL: must run as root (it chowns fixtures)." >&2; exit 1; }

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
START_SH="$SCRIPT_DIR/start.sh"
[ -f "$START_SH" ] || { echo "FATAL: cannot find $START_SH" >&2; exit 1; }

WORK="$(mktemp -d /tmp/start-sh-ownership-harness.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT INT TERM
FAILED=0

# The gateway runs as `node`, uid 1000. A bare-metal host has no such account, so
# fall back to the numeric id: the predicates in start.sh are numeric anyway.
if id -u node >/dev/null 2>&1; then OWNER="node:node"; else OWNER="1000:1000"; fi
echo "Testing $START_SH   (chown target: $OWNER)"

# Extract the contiguous region holding WRONG_OWNED_UIDS and both reclaim functions.
awk '/^WRONG_OWNED_UIDS=/{on=1} on{print; if($0=="}"){n++; if(n==2) exit}}' \
    "$START_SH" | sed "s/node:node/$OWNER/g" > "$WORK/under-test.sh"
grep -q '^reclaim_npm_global_packages()' "$WORK/under-test.sh" || {
    echo "FATAL: extraction failed; has start.sh been restructured?" >&2; exit 1; }

expect_uid() {
    got="$(stat -c %u "$1" 2>/dev/null || echo MISSING)"
    if [ "$got" = "$2" ]; then printf '    PASS  uid=%-6s %s\n' "$got" "$3"
    else printf '    FAIL  uid=%-6s want=%-6s %s\n' "$got" "$2" "$3"; FAILED=1; fi
}

# A tools tree with every ownership case the reclaim has to distinguish.
build_fixture() {
    NM="$WORK/tree/npm/lib/node_modules"
    rm -rf "$WORK/tree"
    mkdir -p "$NM/acpx/lib" "$NM/@openai/codex/dist" "$NM/@anthropic-ai/claude-code" \
             "$NM/sandboxpkg/lib" "$NM/vaultpkg" "$WORK/tree/npm/_cacache/content-v2/aa"
    : > "$NM/acpx/lib/a.js"; : > "$NM/@openai/codex/dist/bin.js"
    : > "$NM/@anthropic-ai/claude-code/cli.js"; : > "$NM/sandboxpkg/lib/s.js"
    : > "$WORK/tree/npm/_cacache/content-v2/aa/blob"
    chown -R 1000:1000 "$WORK/tree/npm"
    chown -R 0:0 "$NM/@openai"                    # root install took the whole scope
    chown -R 0:0 "$NM/@anthropic-ai/claude-code"  # scope fine, package root-owned
    chown -R 20001:20001 "$NM/sandboxpkg"         # sandbox principal, must survive
    chown -R 1500:1500 "$NM/vaultpkg"             # vault broker, below the 20000 line
    chown -R 0:0 "$WORK/tree/npm/_cacache"        # must never be walked or touched
}

# Runs the suite with EASY_VAULT_UID set (arg 1) or unset (empty arg).
run_suite() {
    vault="$1"
    echo
    echo "== EASY_VAULT_UID=${vault:-<unset>} =="
    build_fixture
    (
        RUNTIME_PRINCIPAL_STATE="$WORK/runtime-principals"
        EASY_VAULT_UID="$vault"
        . "$WORK/under-test.sh"
        reclaim_npm_global_packages "$NM"
    )
    echo "  repair pass (exit $?)"
    expect_uid "$NM/@openai"                          1000  "root-owned scope reclaimed"
    expect_uid "$NM/@openai/codex/dist/bin.js"        1000  "file deep inside it reclaimed"
    expect_uid "$NM/@anthropic-ai/claude-code"        1000  "@scope/package (depth 2) reclaimed"
    expect_uid "$NM/@anthropic-ai/claude-code/cli.js" 1000  "file inside that reclaimed"
    expect_uid "$NM/acpx/lib/a.js"                    1000  "healthy package untouched"
    expect_uid "$NM/sandboxpkg"                       20001 "sandbox uid PRESERVED"
    expect_uid "$NM/sandboxpkg/lib/s.js"              20001 "sandbox file PRESERVED"
    expect_uid "$WORK/tree/npm/_cacache/content-v2/aa/blob" 0 "_cacache NOT walked"
    if [ -n "$vault" ]; then
        expect_uid "$NM/vaultpkg" 1500 "vault uid PRESERVED"
    else
        expect_uid "$NM/vaultpkg" 1000 "vault uid reclaimed when unset"
    fi

    # Second pass must be a no-op: nothing left wrong-owned, nothing to change.
    before="$(find "$NM" -printf '%p:%U\n' | sort)"
    (
        RUNTIME_PRINCIPAL_STATE="$WORK/runtime-principals"
        EASY_VAULT_UID="$vault"
        . "$WORK/under-test.sh"
        reclaim_npm_global_packages "$NM"
    )
    if [ "$before" = "$(find "$NM" -printf '%p:%U\n' | sort)" ]; then
        echo "    PASS  second pass changed nothing"
    else
        echo "    FAIL  second pass mutated a healthy tree"; FAILED=1
    fi
}

run_suite ""
run_suite 1500

echo
echo "== missing directory is a clean no-op =="
(
    RUNTIME_PRINCIPAL_STATE="$WORK/runtime-principals"
    EASY_VAULT_UID=""
    . "$WORK/under-test.sh"
    reclaim_npm_global_packages "$WORK/does-not-exist"
) && echo "    PASS  returns 0" || { echo "    FAIL  returned nonzero"; FAILED=1; }

echo
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILURES"
exit "$FAILED"
