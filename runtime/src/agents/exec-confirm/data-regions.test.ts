/**
 * Which parts of a line the recursive-delete scans read as data
 * (T-8048b4f2041e; T-5e1f0c7a9b24; T-1202-guard-delete-false-holds):
 * quoted arguments of non-code/non-rm commands and non-shell here-document bodies.
 */

import { describe, expect, it } from "vitest";
import { blankShellData } from "./data-regions.js";

describe("the data in a line, for the recursive-delete scans", () => {
  it("blanks quoted arguments of data commands and keeps length and quotes", () => {
    const line = 'grep -rn "rm -rf" src | head';
    const blanked = blankShellData(line);
    expect(blanked).toBe('grep -rn "      " src | head');
    expect(blanked).toHaveLength(line.length);

    expect(blankShellData("grep --regexp='rm -rf' f")).toBe("grep --regexp='      ' f");
    expect(blankShellData("printf 'found rm -rf here\\n' >> task.md")).toBe("printf '                   ' >> task.md");
    expect(blankShellData('git commit -m "stop rm -rf false holds"')).toBe('git commit -m "                       "');
    // Unwrapped container/su/flock wrappers running a data command still blank its quoted args.
    expect(blankShellData("docker exec c echo 'rm -rf safe'")).toBe("docker exec c echo '           '");
    expect(blankShellData("docker-compose exec web echo 'rm -rf safe'")).toBe(
      "docker-compose exec web echo '           '",
    );
    expect(blankShellData("kubectl exec pod -- echo 'rm -rf safe'")).toBe("kubectl exec pod -- echo '           '");
    expect(blankShellData("runuser -u x -- echo 'rm -rf safe'")).toBe("runuser -u x -- echo '           '");
    expect(blankShellData("flock /tmp/l echo 'rm -rf safe'")).toBe("flock /tmp/l echo '           '");
    expect(blankShellData("echo 'rm -rf safe' | runuser -u x -- cat")).toBe("echo '           ' | runuser -u x -- cat");
  });

  it("keeps command substitutions inside double quotes while blanking surrounding text and nested data", () => {
    expect(blankShellData('echo "done: $(rm -rf build)"')).toBe('echo "      $(rm -rf build)"');
    expect(blankShellData('echo "escaped \\$(rm -rf build)"')).toBe('echo "                        "');
    expect(blankShellData('echo "double \\\\$(rm -rf build)"')).toBe('echo "         $(rm -rf build)"');

    const ops6 =
      'echo "vault refs: $(grep -c \'vault:{\' "$S/qsnap.sh" || true); rm uses: $(grep -c -E \'(^|[ ;&|(])rm \' "$S/qsnap.sh" || true)"';
    const blanked = blankShellData(ops6);
    expect(blanked).toHaveLength(ops6.length);
    expect(blanked).not.toContain("rm ");
  });

  it("blanks closed non-shell heredoc bodies and keeps newlines and delimiters", () => {
    const plain = "cat > notes.md <<'EOF'\nDo not run rm -f or rm -rf here.\nEOF";
    expect(blankShellData(plain)).toBe(
      `cat > notes.md <<'EOF'\n${" ".repeat("Do not run rm -f or rm -rf here.".length)}\nEOF`,
    );

    const py = "python3 - <<'PY'\nt = open('a.md').read().replace('x', 'rm -rf')\nPY\necho done";
    expect(blankShellData(py)).toBe(
      `python3 - <<'PY'\n${" ".repeat("t = open('a.md').read().replace('x', 'rm -rf')".length)}\nPY\necho done`,
    );

    const unquotedProse = "cat > notes.md <<EOF\nProse naming rm -rf build\nEOF";
    expect(blankShellData(unquotedProse)).not.toContain("rm -rf");

    const unquotedSub = "cat > notes.md <<EOF\n$(rm -rf build)\nEOF";
    expect(blankShellData(unquotedSub)).toContain("$(rm -rf build)");

    const commitHeredoc = "git commit -m \"$(cat <<'EOF'\nDon't hold on rm -rf in notes\nEOF\n)\"";
    expect(blankShellData(commitHeredoc)).not.toContain("rm -rf");

    const prHeredoc = "gh pr create --title x --body \"$(cat <<'EOF'\n1) the guard's rm -rf check\nEOF\n)\"";
    expect(blankShellData(prHeredoc)).not.toContain("rm -rf");
  });

  it("keeps shell commands, code runners, pipes to shells, redirects, here-strings, and unclosed heredocs", () => {
    for (const line of [
      "bash <<'B'\nrm -rf build\nB",
      "pwsh <<'P'\nRemove-Item -Recurse -Force build\nP",
      "ssh host <<'EOF'\nrm -rf /srv/app\nEOF",
      "docker exec -i c sh <<'EOF'\nrm -rf /x\nEOF",
      "kubectl exec -i p -- sh <<'EOF'\nrm -rf /x\nEOF",
      "docker exec c sh -c 'rm -rf build'",
      "docker-compose exec web sh -c 'rm -rf build'",
      "docker container exec c sh -c 'rm -rf build'",
      "docker exec c \"sh\" -c 'rm -rf build'",
      "kubectl exec pod -- sh -c 'rm -rf build'",
      "su -c 'rm -rf build'",
      "runuser -u x -- sh -c 'rm -rf build'",
      "runuser -l root -c 'rm -rf build'",
      "flock /tmp/l -c 'rm -rf build'",
      "echo 'rm -rf build' | su root",
      "echo 'rm -rf build' | runuser root",
      "cat <<'EOF' | sh\nrm -rf build\nEOF",
      "cat <<'EOF' | bash\nrm -rf build\nEOF",
      "echo 'rm -rf build' | sh",
      "(echo 'rm -rf build'; echo ok) | sh",
      "(echo 'rm -rf build') 2>&1 | sh",
      "{ echo 'rm -rf build'; } | sh",
      "for d in a; do echo 'rm -rf build'; done | sh",
      "sh -c 'rm -rf build'",
      'bash -lc "rm -rf build"',
      "eval 'rm -rf build'",
      'rm -r"f" build',
      "ssh host 'rm -rf build'",
      "grep -c x <<< 'rm -rf build'",
      "grep x > 'rm -rf build'",
      "grep 'unclosed",
      "cat > notes.md <<'EOF'\nrm -rf build",
      "python3 - <<PY\nprint('x')\nP\\\nY\nrm -rf build\nPY",
    ]) {
      expect(blankShellData(line), line).toBe(line);
    }

    // Glued redirect on heredoc delimiter ends the heredoc at EOF, leaving `rm -rf build` outside.
    const glued = "cat <<'EOF'>n.md\nx\nEOF\nrm -rf build\nEOF>n.md";
    expect(blankShellData(glued)).toContain("rm -rf build");
  });

  it("reduces an indirect assigning default to a closed `${!}` and keeps the length", () => {
    const line = 'echo "${!r:=a b}"';
    const blanked = blankShellData(line);
    expect(blanked).toBe('echo "${!}      "');
    expect(blanked).toHaveLength(line.length);
  });

  it("does not throw on deeply nested quotes and command substitutions", () => {
    const unbalanced = 'echo "$('.repeat(5000);
    expect(blankShellData(unbalanced)).toBe(unbalanced);

    const balanced = `${'echo "$('.repeat(5000)}x${')"'.repeat(5000)}`;
    expect(() => blankShellData(balanced)).not.toThrow();
  });
});
