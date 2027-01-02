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
#   ssh <host> 'sudo sh -s' < deploy/start-sh-ownership-harness.sh
#
# Exits 0 when every assertion passes, 1 otherwise.

set -u

[ "$(id -u)" = 0 ] || { echo "FATAL: must run as root (it chowns fixtures)." >&2; exit 1; }

SCRIPT_DIR="$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)"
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
        PLAYER_ONE_VAULT_UID="$vault"
        # shellcheck disable=SC1091  # generated in mktemp work dir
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
        PLAYER_ONE_VAULT_UID="$vault"
        # shellcheck disable=SC1091  # generated in mktemp work dir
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
# shellcheck disable=SC2015  # echo does not fail here, so || runs only when the check fails
(
    PLAYER_ONE_VAULT_UID=""
    # shellcheck disable=SC1091  # generated in mktemp work dir
    . "$WORK/under-test.sh"
    reclaim_npm_global_packages "$WORK/does-not-exist"
) && echo "    PASS  returns 0" || { echo "    FAIL  returned nonzero"; FAILED=1; }

# ---------------------------------------------------------------------------
# Suite 2: shared tool access through the player-one-tools group (#300, option 1a).
# The reclaim above is about OWNER. This is about the GROUP grant that lets a
# group member install at all. Same reason it cannot be a vitest: it needs real
# users (one in the retired runtime-principal UID range, which older volumes still
# hold files for) and real group membership.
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
echo "== shared tool access through the player-one-tools group =="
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

    # The group invariant the retired runtime-principal helper asserted.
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
    # shellcheck disable=SC1091  # generated in mktemp work dir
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
    # shellcheck disable=SC2015  # echo does not fail here, so || runs only when the check fails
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

# ---------------------------------------------------------------------------
# Suite 3: per-boot ownership reclaim of devices/ and nodes/ under VAULT_STATE_DIR
# even when both v4 volume-ownership markers are present, without following links.
# ---------------------------------------------------------------------------
echo
echo "== per-boot pairing state reclaim (v4 markers present) =="
awk '
    /^is_real_dir\(\)/ { print; next }
    /^HOME_OWNERSHIP_MARKER=/ { in_region=1 }
    in_region { print }
    in_region && /^if is_real_dir "\$VAULT_STATE_DIR"; then$/ { in_tail=1; next }
    in_tail && /^fi$/ { exit }
' "$START_SH" | sed \
    -e "s|/home/node/.1p|$WORK/s3-home|g" \
    -e "s/node:node/$OWNER/g" > "$WORK/s3-boot.sh"
grep -q 'for pairing_state_dir in devices nodes; do' "$WORK/s3-boot.sh" || {
    echo "FATAL: could not extract pairing state reclaim block from start.sh" >&2; exit 1; }

mkdir -p "$WORK/s3-home" "$WORK/s3-state/devices" "$WORK/s3-state/nodes"
: > "$WORK/s3-home/.player-one-volume-ownership-v4"
: > "$WORK/s3-state/.player-one-volume-ownership-v4"
: > "$WORK/s3-state/untouched-root-file"
printf '%s\n' '["revoked-1"]' > "$WORK/s3-state/devices/revoked.json"
printf '%s\n' '{}' > "$WORK/s3-state/devices/paired.json"
printf '%s\n' '{}' > "$WORK/s3-state/nodes/paired.json"
printf '%s\n' 'outside' > "$WORK/s3-outside-target"
ln -s "$WORK/s3-outside-target" "$WORK/s3-state/devices/escape-link"
printf '%s\n' 'hardlinked' > "$WORK/s3-hardlink-target"
ln "$WORK/s3-hardlink-target" "$WORK/s3-state/devices/hardlink-escape"
chown 1000:1000 "$WORK/s3-home" "$WORK/s3-state" \
    "$WORK/s3-home/.player-one-volume-ownership-v4" "$WORK/s3-state/.player-one-volume-ownership-v4"
chmod 700 "$WORK/s3-state"
chown -R 0:0 "$WORK/s3-state/devices" "$WORK/s3-state/nodes" \
    "$WORK/s3-state/untouched-root-file" "$WORK/s3-outside-target" "$WORK/s3-hardlink-target"
chmod 700 "$WORK/s3-state/devices" "$WORK/s3-state/nodes"
chmod 600 "$WORK/s3-state/devices/revoked.json" "$WORK/s3-state/devices/paired.json" \
    "$WORK/s3-state/nodes/paired.json" "$WORK/s3-state/untouched-root-file" "$WORK/s3-outside-target" \
    "$WORK/s3-hardlink-target"

run_s3_boot() {
    (
        # shellcheck disable=SC2034  # consumed by sourced start.sh snippets
        VAULT_STATE_DIR="$1"
        # shellcheck disable=SC2034  # consumed by sourced start.sh snippets
        PLAYER_ONE_VAULT_UID=""
        # shellcheck disable=SC2317,SC2329  # invoked by sourced start.sh snippets
        log() { :; }
        # shellcheck disable=SC1091  # generated in mktemp work dir
        . "$WORK/under-test.sh"
        # shellcheck disable=SC1091  # generated in mktemp work dir
        . "$WORK/s3-boot.sh"
    )
}

run_s3_boot "$WORK/s3-state"
expect_uid "$WORK/s3-state/untouched-root-file" 0    "v4 markers skipped full volume sweep"
expect_uid "$WORK/s3-state/devices"             1000 "devices dir reclaimed"
expect_uid "$WORK/s3-state/devices/revoked.json" 1000 "root-owned 0600 devices/revoked.json reclaimed"
expect_uid "$WORK/s3-state/devices/paired.json"  1000 "root-owned 0600 devices/paired.json reclaimed"
expect_uid "$WORK/s3-state/nodes"               1000 "nodes dir reclaimed"
expect_uid "$WORK/s3-state/nodes/paired.json"   1000 "root-owned 0600 nodes/paired.json reclaimed"
expect_uid "$WORK/s3-outside-target"            0    "symlink target inside devices/ NOT touched"
expect_uid "$WORK/s3-hardlink-target"           0    "hard-linked file inside devices/ NOT touched"
expect_uid "$WORK/s3-state/devices/hardlink-escape" 0 "hard-link entry inside devices/ NOT touched"

if command -v setpriv >/dev/null 2>&1; then
    revoked_body="$(setpriv --reuid=1000 --regid=1000 --clear-groups cat "$WORK/s3-state/devices/revoked.json" 2>/dev/null || true)"
else
    GW_USER_S3="$(id -nu 1000 2>/dev/null || echo node)"
    revoked_body="$(su -s /bin/sh "$GW_USER_S3" -c "cat '$WORK/s3-state/devices/revoked.json'" 2>/dev/null || true)"
fi
if [ "$revoked_body" = '["revoked-1"]' ]; then
    echo "    PASS  uid 1000 can read mode 0600 devices/revoked.json after reclaim"
else
    echo "    FAIL  uid 1000 could not read mode 0600 devices/revoked.json (got: $revoked_body)"; FAILED=1
fi

# Symlinked devices/ dir and symlinked VAULT_STATE_DIR are never followed.
mkdir -p "$WORK/s3-link-state" "$WORK/s3-outside-devices" "$WORK/s3-outside-state/devices"
: > "$WORK/s3-link-state/.player-one-volume-ownership-v4"
: > "$WORK/s3-outside-state/.player-one-volume-ownership-v4"
printf '%s\n' '[]' > "$WORK/s3-outside-devices/revoked.json"
printf '%s\n' '[]' > "$WORK/s3-outside-state/devices/revoked.json"
chown -R 0:0 "$WORK/s3-outside-devices" "$WORK/s3-outside-state/devices"
ln -s "$WORK/s3-outside-devices" "$WORK/s3-link-state/devices"
ln -s "$WORK/s3-outside-state" "$WORK/s3-state-link"
run_s3_boot "$WORK/s3-link-state"
run_s3_boot "$WORK/s3-state-link"
expect_uid "$WORK/s3-outside-devices/revoked.json"        0 "symlinked devices dir NOT followed"
expect_uid "$WORK/s3-outside-state/devices/revoked.json"  0 "symlinked VAULT_STATE_DIR NOT followed"

# Missing devices/ and nodes/ directories are a clean no-op and are not created.
mkdir -p "$WORK/s3-empty-state"
: > "$WORK/s3-empty-state/.player-one-volume-ownership-v4"
if run_s3_boot "$WORK/s3-empty-state" \
    && [ ! -e "$WORK/s3-empty-state/devices" ] \
    && [ ! -e "$WORK/s3-empty-state/nodes" ]; then
    echo "    PASS  missing devices/ and nodes/ are a clean no-op"
else
    echo "    FAIL  missing devices/ and nodes/ check failed"; FAILED=1
fi

echo
[ "$FAILED" = 0 ] && echo "RESULT: ALL PASS" || echo "RESULT: FAILURES"
exit "$FAILED"
