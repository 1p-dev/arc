#!/usr/bin/env bash
#
# Self-test for the boot-matrix verdict logic.
#
#   bash scripts/boot-matrix/check.test.sh
#
# Docker is not involved: the test synthesises an evidence directory and runs
# `lib/check.mjs` over it. What it pins is the failure mode a checker of this
# kind actually has -- reporting a clean no-op because it read NOTHING. Two
# missing probe files compare equal to each other, and a missing snapshot is
# not an empty diff. Both are cases below, each with the passing set as its
# control.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

pass=0
fail=0
expect() {
  local label="$1" want="$2" got="$3"
  if [ "$want" = "$got" ]; then
    printf 'ok    %s\n' "$label"
    pass=$((pass + 1))
  else
    printf 'FAIL  %s (wanted exit %s, got %s)\n' "$label" "$want" "$got"
    fail=$((fail + 1))
  fi
}

# A complete, passing `baremetal` evidence set.
seed() {
  local dir="$1"
  rm -rf "$dir"
  mkdir -p "$dir/baremetal"
  node -e '
const fs = require("node:fs");
const dir = process.argv[1] + "/baremetal";
const INODE = "12345";
const CONFIG = "/home/node/.1p/1p.json";
const BYTES = "sha256:aaaa";
const configText = JSON.stringify({ gateway: { mode: "local" }, plugins: { load: { paths: [] }, entries: {}, allow: [] } }, null, 2);
const entries = {
  "/home/node/.1p": { path: "/home/node/.1p", kind: "dir", inode: "999" },
  [CONFIG]: { path: CONFIG, kind: "file", inode: INODE },
};
const probe = {
  home: "/home/node",
  resolvedStateDir: "/home/node/.1p",
  entries,
  configBytes: { [CONFIG]: BYTES },
  configText: { [CONFIG]: configText },
};
const before = JSON.parse(JSON.stringify(probe));
const snapshot = { "/home/node": { ".1p": "dir", ".1p/1p.json": "sha256:aaaa" } };
fs.writeFileSync(`${dir}/probe-before.json`, JSON.stringify(before, null, 2));
fs.writeFileSync(`${dir}/snapshot-before.json`, JSON.stringify(snapshot, null, 2));
for (const n of [1, 2, 3]) {
  fs.writeFileSync(`${dir}/ready${n}.txt`, "ready=ready http=200 seconds=5 settled_after=30s\n");
  fs.writeFileSync(`${dir}/state${n}.txt`, "0 true false\n");
  fs.writeFileSync(`${dir}/boot${n}.log`, "boot log with no config write\n");
  fs.writeFileSync(`${dir}/probe-after-boot${n}.json`, JSON.stringify(probe, null, 2));
  fs.writeFileSync(`${dir}/snapshot-after-boot${n}.json`, JSON.stringify(snapshot, null, 2));
}
' "$dir"
}

run_check() {
  local dir="$1" shape="${2:-baremetal}"
  set +e
  node "$HERE/lib/check.mjs" "$dir" "$shape" > "$dir/out.txt" 2>&1
  local rc=$?
  set -e
  echo "$rc"
}

# A complete, passing `tenant-fresh` evidence set: a brand-new k8s tenant whose
# pre-flight seeded the config into the env-pinned state dir, with the chart's
# mountpoint left as the chart mounted it.
seed_tenant_fresh() {
  local dir="$1"
  rm -rf "$dir"
  mkdir -p "$dir/tenant-fresh"
  node -e '
const fs = require("node:fs");
const dir = process.argv[1] + "/tenant-fresh";
const CONFIG = "/data/state/1p.json";
const BYTES = "sha256:cccc";
const configText = JSON.stringify(
  { gateway: { mode: "local" }, plugins: { load: { paths: [] }, entries: {}, installs: {}, allow: [] } },
  null,
  2,
);
const probe = {
  home: "/home/node",
  resolvedStateDir: "/data/state",
  entries: {
    "/data/state": { path: "/data/state", kind: "dir", inode: "10" },
    "/data/state/1p.json": { path: CONFIG, kind: "file", inode: "11" },
    "/home/node/.1p": { path: "/home/node/.1p", kind: "dir", inode: "12" },
    // The home config path, linked at the live config by the state-tree
    // merge. The chart hardcodes it in the search-indexer env.
    "/home/node/.1p/1p.json": {
      path: "/home/node/.1p/1p.json",
      kind: "symlink",
      linkTarget: CONFIG,
      linkTargetIsRelative: false,
      realpath: CONFIG,
      inode: "11",
    },
  },
  configBytes: { [CONFIG]: BYTES },
  configText: { [CONFIG]: configText },
};
const before = JSON.parse(JSON.stringify(probe));
before.entries["/data/state/1p.json"] = { path: CONFIG, kind: "absent" };
delete before.configBytes[CONFIG];
delete before.configText[CONFIG];
const snapshot = {
  "/data/state": { "1p.json": BYTES },
  "/home/node/.1p": { workspaces: "dir", "1p.json": "link:/data/state/1p.json" },
};
fs.writeFileSync(`${dir}/probe-before.json`, JSON.stringify(before, null, 2));
fs.writeFileSync(`${dir}/snapshot-before.json`, JSON.stringify({ "/data/state": {}, "/home/node/.1p": {} }, null, 2));
for (const n of [1, 2, 3]) {
  fs.writeFileSync(`${dir}/ready${n}.txt`, "ready=ready http=200 seconds=7 settled_after=30s\n");
  fs.writeFileSync(`${dir}/state${n}.txt`, "0 true false\n");
  fs.writeFileSync(`${dir}/boot${n}.log`, "boot log with no config write\n");
  fs.writeFileSync(`${dir}/probe-after-boot${n}.json`, JSON.stringify(probe, null, 2));
  fs.writeFileSync(`${dir}/snapshot-after-boot${n}.json`, JSON.stringify(snapshot, null, 2));
}
' "$dir"
}

# 1. The control: a complete, passing set passes. Without this row, every
#    "correctly failed" row below could be the checker failing for its own
#    reasons.
seed "$TMP/good"
expect "a complete passing evidence set exits 0" 0 "$(run_check "$TMP/good")"

# 2. Missing evidence must never read as a no-op.
seed "$TMP/noprobe"
rm "$TMP/noprobe/baremetal/probe-after-boot2.json" "$TMP/noprobe/baremetal/probe-after-boot3.json"
expect "missing probes do not read as a settled no-op" 1 "$(run_check "$TMP/noprobe")"

seed "$TMP/nosnap"
rm "$TMP/nosnap/baremetal/snapshot-after-boot3.json"
expect "a missing snapshot is not an empty diff" 1 "$(run_check "$TMP/nosnap")"

# 3. A real regression in each criterion is caught.
seed "$TMP/drift"
node -e '
const fs=require("node:fs");const f=process.argv[1];
const p=JSON.parse(fs.readFileSync(f,"utf8"));
p.configBytes["/home/node/.1p/1p.json"]="sha256:bbbb";
fs.writeFileSync(f,JSON.stringify(p,null,2));
' "$TMP/drift/baremetal/probe-after-boot3.json"
expect "config bytes drifting on the last boot fails" 1 "$(run_check "$TMP/drift")"

seed "$TMP/resolver"
node -e '
const fs=require("node:fs");const f=process.argv[1];
const p=JSON.parse(fs.readFileSync(f,"utf8"));
p.resolvedStateDir="/home/node/.other";
fs.writeFileSync(f,JSON.stringify(p,null,2));
' "$TMP/resolver/baremetal/probe-after-boot1.json"
expect "a resolver answering another state dir fails" 1 "$(run_check "$TMP/resolver")"

seed "$TMP/writer"
printf 'Config overwrite: /home/node/.1p/1p.json (writer=some-new-writer, sha256 a -> b, backup=x)\n' \
  >> "$TMP/writer/baremetal/boot3.log"
expect "an unknown writer on the last boot fails" 1 "$(run_check "$TMP/writer")"

# 4. The fresh-tenant criteria, with their own control.
seed_tenant_fresh "$TMP/tenantfresh"
expect "a fresh tenant born on the Player One name passes" 0 "$(run_check "$TMP/tenantfresh" tenant-fresh)"

seed_tenant_fresh "$TMP/tenantnoconfig"
node -e '
const fs=require("node:fs");
for (const n of [1,2,3]) {
  const f=`${process.argv[1]}/tenant-fresh/probe-after-boot${n}.json`;
  const p=JSON.parse(fs.readFileSync(f,"utf8"));
  p.entries["/data/state/1p.json"]={path:"/data/state/1p.json",kind:"absent"};
  p.configText={};
  p.configBytes={};
  fs.writeFileSync(f,JSON.stringify(p,null,2));
}
' "$TMP/tenantnoconfig"
expect "a fresh tenant with no config in the state dir fails" 1 "$(run_check "$TMP/tenantnoconfig" tenant-fresh)"

seed_tenant_fresh "$TMP/tenantmount"
node -e '
const fs=require("node:fs");const f=process.argv[1];
const p=JSON.parse(fs.readFileSync(f,"utf8"));
p.entries["/home/node/.1p"]={path:"/home/node/.1p",kind:"symlink",linkTarget:"/data/state",linkTargetIsRelative:false,inode:"10"};
fs.writeFileSync(f,JSON.stringify(p,null,2));
' "$TMP/tenantmount/tenant-fresh/probe-after-boot1.json"
expect "a chart mountpoint replaced by a link fails" 1 "$(run_check "$TMP/tenantmount" tenant-fresh)"

# The home config path must be a link onto the live config. A REAL file there
# is a second config that drifts, and a MISSING one breaks the chart's
# hardcoded search-indexer path. Both must fail.
seed_tenant_fresh "$TMP/tenantrealfile"
node -e '
const fs=require("node:fs");const d=process.argv[1]+"/tenant-fresh";
for (const n of [1,2,3]) {
  const f=`${d}/probe-after-boot${n}.json`;
  const p=JSON.parse(fs.readFileSync(f,"utf8"));
  p.entries["/home/node/.1p/1p.json"]={path:"/home/node/.1p/1p.json",kind:"file",inode:"99"};
  fs.writeFileSync(f,JSON.stringify(p,null,2));
}
const s=`${d}/snapshot-after-boot3.json`;
const snap=JSON.parse(fs.readFileSync(s,"utf8"));
snap["/home/node/.1p"]["1p.json"]="sha256:dddd";
fs.writeFileSync(s,JSON.stringify(snap,null,2));
' "$TMP/tenantrealfile"
expect "a real config file at the home config path fails" 1 "$(run_check "$TMP/tenantrealfile" tenant-fresh)"

seed_tenant_fresh "$TMP/tenantnolink"
node -e '
const fs=require("node:fs");const d=process.argv[1]+"/tenant-fresh";
for (const n of [1,2,3]) {
  const f=`${d}/probe-after-boot${n}.json`;
  const p=JSON.parse(fs.readFileSync(f,"utf8"));
  p.entries["/home/node/.1p/1p.json"]={path:"/home/node/.1p/1p.json",kind:"absent"};
  fs.writeFileSync(f,JSON.stringify(p,null,2));
}
const s=`${d}/snapshot-after-boot3.json`;
const snap=JSON.parse(fs.readFileSync(s,"utf8"));
delete snap["/home/node/.1p"]["1p.json"];
fs.writeFileSync(s,JSON.stringify(snap,null,2));
' "$TMP/tenantnolink"
expect "a missing home config link fails" 1 "$(run_check "$TMP/tenantnolink" tenant-fresh)"

printf '\n%s passed, %s failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ]
