import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

/**
 * #858: a rebuild of the bare-metal browser image removes the build it
 * superseded, by id, once no container uses it, and never prunes anything
 * else. The real script runs against a `docker` stub that keeps its state in
 * files: images (`id label`), the tag, and containers (`id|name|image|kind|running`).
 */

const scriptPath = fileURLToPath(new URL("../scripts/sandbox-browser-setup.sh", import.meta.url));
const IMAGE = "player-one-sandbox-browser:bookworm-slim";

const DOCKER_STUB = String.raw`#!/usr/bin/env bash
S="$STUB_STATE"
printf '%s\n' "$*" >> "$S/log"
in_use() { awk -F'|' -v id="$1" '$3 == id { found = 1 } END { exit found ? 0 : 1 }' "$S/containers"; }
case "$1 $2" in
  "image inspect")
    [ -s "$S/tag" ] || exit 1; cat "$S/tag"; exit 0 ;;
  "image rm")
    id="$3"
    if in_use "$id"; then echo "conflict: image is being used by a container" >&2; exit 1; fi
    grep -q "^$id " "$S/images" || { echo "No such image: $id" >&2; exit 1; }
    grep -v "^$id " "$S/images" > "$S/images.new" || true; mv "$S/images.new" "$S/images"; exit 0 ;;
  "image prune"|"system prune")
    exit 0 ;;
esac
case "$1" in
  build)
    [ -z "$STUB_BUILD_FAIL" ] || { echo "build failed" >&2; exit 1; }
    grep -q "^$STUB_NEW_ID " "$S/images" || echo "$STUB_NEW_ID 1" >> "$S/images"
    printf '%s\n' "$STUB_NEW_ID" > "$S/tag"; exit 0 ;;
  ps)
    for filter in "$@"; do :; done
    case "$filter" in
      label=player-one.browser-login.image-keeper=true) awk -F'|' '$4 == "keeper" { print $1 }' "$S/containers" ;;
      ancestor=*) awk -F'|' -v id="$(sed 's/^ancestor=//' <<<"$filter")" '$3 == id { print $1 }' "$S/containers" ;;
    esac
    exit 0 ;;
  images)
    tag="$(cat "$S/tag" 2>/dev/null)"
    case "$*" in
      *"label=player-one.browser-login.image=true"*) awk -v tag="$tag" '$2 == 1 && $1 != tag { print $1 }' "$S/images" ;;
    esac
    exit 0 ;;
  inspect)
    fmt="$3"; id="$4"
    line="$(awk -F'|' -v id="$id" '$1 == id' "$S/containers")"
    case "$fmt" in
      *Image*) cut -d'|' -f3 <<<"$line" ;;
      *Running*) cut -d'|' -f5 <<<"$line" ;;
    esac
    exit 0 ;;
  start)
    exit 0 ;;
  rm)
    for target in "$@"; do :; done
    awk -F'|' -v t="$target" '$1 != t && $2 != t' "$S/containers" > "$S/containers.new"; mv "$S/containers.new" "$S/containers"
    exit 0 ;;
  run)
    name=""; prev=""
    for a in "$@"; do [ "$prev" = "--name" ] && name="$a"; prev="$a"; done
    n=$(( $(wc -l < "$S/containers") + 100 ))
    echo "c$n|$name|$(cat "$S/tag")|keeper|true" >> "$S/containers"
    echo "c$n"; exit 0 ;;
esac
echo "docker stub: unhandled: $*" >&2
exit 2
`;

let dir: string;
let state: string;

function setState(params: { tag?: string; images: string[]; containers?: string[] }) {
  fs.writeFileSync(path.join(state, "tag"), params.tag ? `${params.tag}\n` : "");
  fs.writeFileSync(path.join(state, "images"), params.images.map((line) => `${line}\n`).join(""));
  fs.writeFileSync(path.join(state, "containers"), (params.containers ?? []).map((line) => `${line}\n`).join(""));
  fs.writeFileSync(path.join(state, "log"), "");
}

function runSetup(env: Record<string, string> = {}) {
  return spawnSync("bash", [scriptPath], {
    encoding: "utf8",
    env: {
      PATH: `${path.join(dir, "bin")}:/usr/bin:/bin`,
      HOME: dir,
      STUB_STATE: state,
      PLAYER_ONE_BROWSER_LOGIN_DOCKER_IMAGE: IMAGE,
      ...env,
    },
  });
}

function images(): string[] {
  return fs
    .readFileSync(path.join(state, "images"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => line.split(" ")[0]);
}

function dockerLog(): string {
  return fs.readFileSync(path.join(state, "log"), "utf8");
}

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "sandbox-browser-setup-"));
  state = path.join(dir, "state");
  fs.mkdirSync(state);
  fs.mkdirSync(path.join(dir, "bin"));
  fs.writeFileSync(path.join(dir, "bin", "docker"), DOCKER_STUB, { mode: 0o755 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("sandbox-browser-setup.sh removes the builds it supersedes (#858)", () => {
  it("a rebuild removes the previous build once its old keeper is gone", () => {
    setState({
      tag: "sha256:old",
      images: ["sha256:old 1", "sha256:postgres 0"],
      containers: ["c1|player-one-browser-login-image-keeper-old|sha256:old|keeper|true"],
    });
    const result = runSetup({ STUB_NEW_ID: "sha256:new" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Removed superseded ${IMAGE} build sha256:old`);
    expect(images()).toEqual(["sha256:postgres", "sha256:new"]);
    // Removed by id, and never by a blanket prune.
    expect(dockerLog()).toContain("image rm sha256:old");
    expect(dockerLog()).not.toMatch(/prune/);
  });

  it("an unchanged rebuild removes nothing", () => {
    setState({
      tag: "sha256:same",
      images: ["sha256:same 1"],
      containers: ["c1|player-one-browser-login-image-keeper-same|sha256:same|keeper|true"],
    });
    const result = runSetup({ STUB_NEW_ID: "sha256:same" });
    expect(result.status, result.stderr).toBe(0);
    expect(images()).toEqual(["sha256:same"]);
    expect(dockerLog()).not.toContain("image rm");
  });

  it("keeps a previous build a login session still uses, and removes it on a later rebuild", () => {
    setState({
      tag: "sha256:old",
      images: ["sha256:old 1"],
      containers: [
        "c1|player-one-browser-login-image-keeper-old|sha256:old|keeper|true",
        "c2|login-session|sha256:old|session|true",
      ],
    });
    let result = runSetup({ STUB_NEW_ID: "sha256:mid" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Kept superseded ${IMAGE} build sha256:old: in use by 1 container(s)`);
    expect(images()).toContain("sha256:old");

    // The session ends; the next rebuild sweeps the untagged, labelled leftover too.
    const containers = fs.readFileSync(path.join(state, "containers"), "utf8");
    fs.writeFileSync(
      path.join(state, "containers"),
      containers
        .split("\n")
        .filter((line) => line && !line.includes("login-session"))
        .map((line) => `${line}\n`)
        .join(""),
    );
    result = runSetup({ STUB_NEW_ID: "sha256:new" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toContain(`Removed superseded ${IMAGE} build sha256:old`);
    expect(result.stdout).toContain(`Removed superseded ${IMAGE} build sha256:mid`);
    expect(images()).toEqual(["sha256:new"]);
  });

  it("never touches an untagged image that is not a browser-login build", () => {
    setState({
      tag: "sha256:old",
      images: ["sha256:old 1", "sha256:someone-elses 0"],
      containers: ["c1|player-one-browser-login-image-keeper-old|sha256:old|keeper|true"],
    });
    const result = runSetup({ STUB_NEW_ID: "sha256:new" });
    expect(result.status, result.stderr).toBe(0);
    expect(images()).toContain("sha256:someone-elses");
    expect(dockerLog()).not.toContain("image rm sha256:someone-elses");
  });

  it("a failed build removes nothing and fails", () => {
    setState({
      tag: "sha256:old",
      images: ["sha256:old 1"],
      containers: ["c1|player-one-browser-login-image-keeper-old|sha256:old|keeper|true"],
    });
    const result = runSetup({ STUB_NEW_ID: "sha256:new", STUB_BUILD_FAIL: "1" });
    expect(result.status).not.toBe(0);
    expect(images()).toEqual(["sha256:old"]);
    expect(dockerLog()).not.toContain("image rm");
  });

  it("a removal docker refuses is logged and does not fail the setup", () => {
    setState({
      tag: "sha256:old",
      // The stub knows no such image, so `image rm` fails.
      images: [],
      containers: ["c1|player-one-browser-login-image-keeper-old|sha256:old|keeper|true"],
    });
    const result = runSetup({ STUB_NEW_ID: "sha256:new" });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain(`Could not remove superseded ${IMAGE} build sha256:old; left in place`);
  });
});
