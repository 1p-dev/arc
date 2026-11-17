import fs from "node:fs";
import path from "node:path";

/**
 * A stand-in for `player-one-vault file` for the tests of a harness's key
 * files: the same contract (`file NAME=vault:{id} -- command...`), a file in a
 * `.player-one-vault-materials-<pid>-<n>` directory under `$TMPDIR` at mode
 * 0600, the path in `NAME` for the command, the directory removed when the
 * command ends. The real launcher resolves the value through the broker; this
 * one writes the fixed `material` it was made with. The tests of the real
 * launcher are in `services/vault`.
 *
 * `loose-mode` leaves the file readable by others, `exits-early` fails as a
 * launcher does that cannot reach the broker, `hangs` never gets as far as a
 * file, and `silent` runs the command with its output thrown away, so nothing
 * says where the file is, and
 * `redacted-path` replaces what the command prints with `[REDACTED]`, as the real
 * launcher's output filter does to any run of bytes equal to a value it holds.
 */
export type FakeKeyLauncherMode = "normal" | "loose-mode" | "exits-early" | "silent" | "redacted-path" | "hangs";

export function writeFakeKeyLauncher(
  directory: string,
  options: { material: string; mode?: FakeKeyLauncherMode },
): string {
  const mode = options.mode ?? "normal";
  const script = [
    "#!/bin/sh",
    '[ "$1" = file ] || exit 64',
    "shift",
    'bind="$1"; shift',
    '[ "$1" = -- ] || exit 64',
    "shift",
    'name="${bind%%=*}"',
    ...(mode === "exits-early" ? ['echo "the launcher could not reach the broker" >&2', "exit 70"] : []),
    ...(mode === "hangs" ? ["sleep 30"] : []),
    'dir="${TMPDIR:-/tmp}/.player-one-vault-materials-$$-$(date +%s%N | tail -c 8)"',
    'mkdir -m 700 "$dir" || exit 70',
    'file="$dir/material-1"',
    `( umask 077; printf '%s' '${options.material}' > "$file" )`,
    ...(mode === "loose-mode" ? ['chmod 644 "$file"'] : []),
    `trap 'rm -rf "$dir"' EXIT HUP TERM`,
    'export "$name=$file"',
    ...(mode === "silent" ? ["exec >/dev/null"] : []),
    ...(mode === "redacted-path" ? ['"$@" | sed "s/.*/[REDACTED]/"'] : ['"$@"']),
    "",
  ].join("\n");
  const launcher = path.join(directory, `fake-player-one-vault-${mode}`);
  fs.writeFileSync(launcher, script, { mode: 0o755 });
  return launcher;
}
