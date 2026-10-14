#!/bin/sh
# Behavioural harness for the tool-ownership reclaim in start.sh (issue #300).
#
# WHY THIS EXISTS, AND WHY IT IS NOT A VITEST FILE
# The reclaim decides what to repair by file OWNER, so exercising it needs files
# owned by root, by a sandbox principal (uid >= 20000) and by the vault broker.
# Creating those needs root, which CI and a normal dev box do not have, so the
# vitest guard in runtime/src/start-sh-tools-ownership.test.ts can only assert the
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
#   ssh <host> 'sudo sh -s' < ops/deploy/start-sh-ownership-harness.sh
#
# Exits 0 when every assertion passes, 1 otherwise.

set -u

[ "$(id -u)" = 0 ] || { echo "FATAL: must run as root (it chowns fixtures)." >&2; exit 1; }

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
START_SH="$SCRIPT_DIR/start.sh"
[ -f "$START_SH" ] || { echo "FATAL: cannot find $START_SH" >&2; exit 1; }

WORK="$(mktemp -d /tmp/start-sh-ownership-harness.XXXXXX)"
trap 'rm -rf "$WORK"' EXIT INT TERM
# mktemp -d is 0700. Suite 2 runs commands AS other users, and they must be able
# to traverse into the fixtures, so open the container dir (test data only).
chmod 755 "$WORK"
FAILED=0

# The runtime runs as `node`, uid 1000. A bare-metal host has no such account, so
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

# Runs the suite with PLAYER_ONE_VAULT_UID set (arg 1) or unset (empty arg).
run_suite() {
    vault="$1"
    echo
    echo "== PLAYER_ONE_VAULT_UID=${vault:-<unset>} =="
    build_fixture
    (
        RUNTIME_PRINCIPAL_STATE="$WORK/runtime-principals"
        PLAYER_ONE_VAULT_UID="$vault"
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
        PLAYER_ONE_VAULT_UID="$vault"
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
    PLAYER_ONE_VAULT_UID=""
    . "$WORK/under-test.sh"
    reclaim_npm_global_packages "$WORK/does-not-exist"
) && echo "    PASS  returns 0" || { echo "    FAIL  returned nonzero"; FAILED=1; }

# ---------------------------------------------------------------------------
# Suite 2: shared tool access for agent runtime principals (#300, option 1a).
# The reclaim above is about OWNER. This is about the GROUP grant that lets an
# ordinary agent install at all. Same reason it cannot be a vitest: it needs real
# users in the runtime-principal UID range and real group membership.
# ---------------------------------------------------------------------------

TOOLS_GROUP_GID=1900
PRINCIPAL_UID=23999
PRINCIPAL_USER=ocr-harnessprobe00000000
OUTSIDER_UID=20999
OUTSIDER_USER=oc-harness-outsider

group_suite_cleanup() {
    userdel "$PRINCIPAL_USER" 2>/dev/null || true
    groupdel "$PRINCIPAL_USER" 2>/dev/null || true
    userdel "$OUTSIDER_USER" 2>/dev/null || true
    groupdel "$OUTSIDER_USER" 2>/dev/null || true
    [ "${GROUP_PREEXISTED:-no}" = yes ] || groupdel player-one-tools 2>/dev/null || true
    rm -rf "$WORK/tools" "$WORK/phome" "$WORK/ohome"
}

echo
echo "== shared tool access for runtime principals =="
if ! command -v setfacl >/dev/null 2>&1; then
    echo "    SKIP  setfacl unavailable on this host"
else
    trap 'group_suite_cleanup; rm -rf "$WORK"' EXIT INT TERM
    if getent group player-one-tools >/dev/null 2>&1; then GROUP_PREEXISTED=yes; else
        GROUP_PREEXISTED=no; groupadd -g "$TOOLS_GROUP_GID" player-one-tools
    fi
    TOOLS_GID="$(getent group player-one-tools | cut -d: -f3)"

    # A principal (in the group) and an outsider in the sandbox range (NOT in it).
    for spec in "$PRINCIPAL_USER:$PRINCIPAL_UID:player-one-tools:$WORK/phome" \
                "$OUTSIDER_USER:$OUTSIDER_UID::$WORK/ohome"; do
        u=${spec%%:*}; rest=${spec#*:}; uu=${rest%%:*}; rest=${rest#*:}
        g=${rest%%:*}; hm=${rest#*:}
        userdel "$u" 2>/dev/null || true; groupdel "$u" 2>/dev/null || true
        groupadd -g "$uu" "$u"
        useradd -u "$uu" -g "$u" -s /bin/sh -d "$hm" -M -p '*' "$u"
        usermod -u "$uu" -g "$u" -G "$g" -d "$hm" -s /bin/sh -p '*' "$u"
        mkdir -p "$hm" && chown "$uu":"$uu" "$hm"
    done

    # The provisioning assertion from runtime-principal.sh, verbatim in shape.
    observed="$(id -G "$PRINCIPAL_USER" | tr ' ' '\n' | sort -n | tr '\n' ' ')"
    expected="$(printf '%s\n%s\n' "$PRINCIPAL_UID" "$TOOLS_GID" | sort -n | tr '\n' ' ')"
    if [ "$observed" = "$expected" ]; then
        echo "    PASS  principal groups are exactly {own, player-one-tools}"
    else
        echo "    FAIL  groups observed=[$observed] expected=[$expected]"; FAILED=1
    fi

    # Apply the REAL group/ACL loop out of start.sh against a temp tree.
    TOOLS_ROOT="$WORK/tools"
    mkdir -p "$TOOLS_ROOT/bin" "$TOOLS_ROOT/npm/lib/node_modules" "$TOOLS_ROOT/npm/bin"
    chown -R 1000:1000 "$TOOLS_ROOT" 2>/dev/null || true
    sed -n '/^    for tools_dir in/,/^    done$/p' "$START_SH" > "$WORK/grant.sh"
    grep -q "chgrp player-one-tools" "$WORK/grant.sh" || {
        echo "FATAL: could not extract the group grant loop from start.sh" >&2; exit 1; }
    . "$WORK/grant.sh"

    NM="$TOOLS_ROOT/npm/lib/node_modules"
    if su -s /bin/sh "$PRINCIPAL_USER" -c "mkdir -p '$NM/@scope/pkg'" 2>/dev/null; then
        echo "    PASS  principal can install into the shared tree"
    else
        echo "    FAIL  principal still cannot write the shared tree"; FAILED=1
    fi

    mode="$(stat -c %A "$NM/@scope" 2>/dev/null || echo none)"
    grp="$(stat -c %G "$NM/@scope" 2>/dev/null || echo none)"
    case "$mode" in
        ?rwxrw[sx]*) echo "    PASS  new content is group-writable ($mode $grp)" ;;
        *) echo "    FAIL  new content not group-writable ($mode $grp) -- default ACL missing?"; FAILED=1 ;;
    esac
    [ "$grp" = player-one-tools ] && echo "    PASS  new content inherits player-one-tools" \
        || { echo "    FAIL  new content group is $grp"; FAILED=1; }

    GW_USER="$(id -nu 1000 2>/dev/null || echo node)"
    if su -s /bin/sh "$GW_USER" -c "touch '$NM/.nodewrite'" 2>/dev/null; then
        echo "    PASS  the gateway user can still write"
    else
        echo "    FAIL  the gateway user lost write access"; FAILED=1
    fi

    # The grant must be NARROW: a sandbox-range user outside the group stays locked
    # out. Sandbox agents are isolated by design and must not get the shared toolbox.
    if su -s /bin/sh "$OUTSIDER_USER" -c "mkdir '$NM/@evil'" 2>/dev/null; then
        echo "    FAIL  a non-member wrote the shared tree"; FAILED=1
    else
        echo "    PASS  non-member (sandbox-range) is still denied"
    fi

    group_suite_cleanup
    trap 'rm -rf "$WORK"' EXIT INT TERM
fi

echo
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILURES"
exit "$FAILED"
