/**
 * Which parts of a line the recursive-delete scans read as data
 * (T-8048b4f2041e): a grep's quoted pattern and a non-shell interpreter's
 * here-document, on a line that runs no other code.
 */

import { describe, expect, it } from "vitest";
import { blankShellData } from "./data-regions.js";

describe("the data in a line, for the recursive-delete scans", () => {
  it("blanks a grep's quoted pattern and keeps the length", () => {
    const line = 'grep -rn "rm -rf" src | head';
    const blanked = blankShellData(line);
    expect(blanked).toBe('grep -rn "      " src | head');
    expect(blanked).toHaveLength(line.length);
  });

  it("blanks a pattern glued to its option, but not past a launcher", () => {
    expect(blankShellData("grep --regexp='rm -rf' f")).toBe("grep --regexp='      ' f");
    for (const line of ["sudo grep --regexp='rm -rf' f", "watch grep 'x; rm -rf build' f", "X=1 grep 'rm -rf' f"]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("blanks a python here-document's body and keeps its newlines and delimiter", () => {
    const line = "python3 - <<'PY'\nx = 'rm -rf build'\nPY\necho done";
    expect(blankShellData(line)).toBe(`python3 - <<'PY'\n${" ".repeat("x = 'rm -rf build'".length)}\nPY\necho done`);
  });

  it("keeps a here-document's body that runs a command, or that the shell expands", () => {
    for (const line of [
      "python3 - <<'PY'\nimport os\nos.system('rm -rf build')\nPY",
      "python3 - <<PY\nx = '$HOME rm -rf build'\nPY",
      "node <<'JS'\nrequire('child_process').execSync('rm -rf dist')\nJS",
      "perl <<'PL'\nopen(my $f, '|-', 'rm -rf build');\nPL",
      "tclsh <<'T'\nexec rm -rf build\nT",
      "pwsh <<'P'\nRemove-Item -Recurse -Force build\nP",
      "bash <<'B'\nrm -rf build\nB",
    ]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("keeps everything on a line that runs other code, pipes the body or redefines names", () => {
    for (const line of [
      "python3 - <<'PY' | sh\nprint('rm -rf build')\nPY",
      "python3 - <<'PY' > run.sh && bash run.sh\nprint('rm -rf build')\nPY",
      "cat notes | python3 - <<'PY'\nprint('rm -rf build')\nPY",
      'grep "rm -rf" notes | sh',
      'grep "rm -rf" notes; eval "$x"',
      'grep "rm -rf" notes | xargs -I{} sh -c {}',
      "grep() { eval \"$1\"; }; grep 'rm -rf build'",
      "alias grep=eval; grep 'rm -rf build'",
      "PATH=./bin:$PATH grep 'rm -rf build' f",
      'grep "$(rm -rf build)" f',
      "grep `rm -rf build` f",
      "grep -f <(rm -rf build) f",
      'grep "rm -rf \\"x\\"" f',
      'grep "rm -rf $X" f',
      "c=grep; $c 'rm -rf build' f",
      "rg --pre ./x 'rm -rf build' f",
      "grep 'unclosed",
    ]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("blanks a body only when the interpreter runs it as its own program", () => {
    const body = "print('rm -rf build')";
    expect(blankShellData(`python3 - <<'PY' > out.txt\n${body}\nPY`)).not.toContain("rm -rf");
    for (const line of [
      `python3 -c "import os, sys; os.system(sys.stdin.read())" <<'PY'\n${body}\nPY`,
      `python3 run_stdin.py <<'PY'\n${body}\nPY`,
      `python3 -m runner <<'PY'\n${body}\nPY`,
      `node -e "x" <<'JS'\n${body}\nJS`,
    ]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("blanks only when every other program on the line is an inert reader", () => {
    expect(blankShellData("grep -rn 'rm -rf' src | sort | uniq -c | head")).not.toContain("rm -rf");
    for (const line of [
      "grep 'rm -rf build' notes > run.sh; ./run.sh",
      "grep 'rm -rf build' notes | awk '{ system($0) }'",
      "grep 'rm -rf build' notes | sed -n 'e'",
      "grep 'rm -rf build' notes > Makefile; make",
      "grep 'rm -rf build' notes | sort --compress-program=sh",
      "grep 'rm -rf build' notes | rg --pre ./x y",
    ]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("does not blank a here-string or a redirection target", () => {
    expect(blankShellData("grep -c x <<< 'rm -rf build'")).toBe("grep -c x <<< 'rm -rf build'");
    expect(blankShellData("grep x > 'rm -rf build'")).toBe("grep x > 'rm -rf build'");
  });

  it("reads only python bodies as data, and only those that bind and write literals", () => {
    for (const line of [
      "python3 <<'PY'\ndef main():\n    print('rm -rf build')\nmain()\nPY",
      "python3 <<'PY'\nimport os\nprint('rm -rf build')\nPY",
      "node - <<'JS'\nconsole.log('rm -rf dist');\nJS",
      "perl <<'PL'\nprint 'rm -rf build';\nPL",
      "ruby <<'R'\nputs 'rm -rf build'\nR",
    ]) {
      expect(blankShellData(line)).toBe(line);
    }
  });

  it("keeps an unquoted body with a backslash-newline, which bash joins before it finds the delimiter", () => {
    const line = "python3 - <<PY\nprint('x')\nP\\\nY\nrm -rf build\nPY";
    expect(blankShellData(line)).toBe(line);
  });

  it("blanks a quoted cat or tee here-document body alone or with allow-listed git commands (T-5e1f0c7a9b24)", () => {
    const plain = "cat > notes.md <<'EOF'\nDo not run rm -f or rm -rf here.\nEOF";
    expect(blankShellData(plain)).toBe(
      `cat > notes.md <<'EOF'\n${" ".repeat("Do not run rm -f or rm -rf here.".length)}\nEOF`,
    );
    expect(blankShellData(plain)).toHaveLength(plain.length);

    const withGit = [
      "cat > arc-000000000000/tasks/T-5e1f0c7a9b24.md <<'EOF'",
      "Quotes rm -f /tmp/.sk-*.md and rm -rf as prose.",
      "EOF",
      'git add arc-000000000000/tasks/T-5e1f0c7a9b24.md && git commit -m "File bug" && git push',
    ].join("\n");
    const blankedGit = blankShellData(withGit);
    expect(blankedGit).not.toContain("rm -rf");
    expect(blankedGit).not.toContain("rm -f");
    expect(blankedGit).toHaveLength(withGit.length);

    const withCdAndGit = [
      "cd /home/operator/repos/arc-arc && cat > arc-000000000000/tasks/T-5e1f0c7a9b24.md <<'EOF'",
      "rm -rf prose",
      "EOF",
      'git -C /home/operator/repos/arc-arc add arc-000000000000/tasks/T-5e1f0c7a9b24.md && git -C /home/operator/repos/arc-arc commit -m "Update" && git -C /home/operator/repos/arc-arc push',
    ].join("\n");
    expect(blankShellData(withCdAndGit)).not.toContain("rm -rf");

    const withTee = "tee -a notes.md <<'EOF'\nrm -rf prose\nEOF\ngit add notes.md && git commit -m \"note\"";
    expect(blankShellData(withTee)).not.toContain("rm -rf");
  });

  it("keeps a cat/tee here-document when unquoted, unclosed, piped, followed by a runner, or touching git config/hooks", () => {
    for (const line of [
      "cat > notes.md <<EOF\n$(rm -rf build)\nEOF",
      "cat > notes.md <<EOF\nrm -rf build\nEOF",
      "cat > notes.md <<'EOF'\nrm -rf build",
      "cat <<'EOF' | sh\nrm -rf build\nEOF",
      "cat <<'EOF' | bash\nrm -rf build\nEOF",
      "tee run.sh <<'EOF' | sh\nrm -rf build\nEOF",
      "cat > run.sh <<'EOF'\nrm -rf build\nEOF\nbash run.sh",
      "cat > run.sh <<'EOF'\nrm -rf build\nEOF\nsh run.sh",
      "cat > run.sh <<'EOF'\nrm -rf build\nEOF\neval 'rm -rf build'",
      "cat > run.sh <<'EOF'\nrm -rf build\nEOF\n. ./run.sh",
      "cat > run.sh <<'EOF'\nrm -rf build\nEOF\nchmod +x run.sh && ./run.sh",
      "cat > .git/hooks/pre-commit <<'EOF'\n#!/bin/sh\nrm -rf build\nEOF\ngit commit -m x",
      "cat > '.'git/hooks/pre-commit <<'EOF'\n#!/bin/sh\nrm -rf build\nEOF\ngit commit -m x",
      "cat > .gitattributes <<'EOF'\nrm -rf build\nEOF\ngit add .gitattributes && git commit -m x",
      "cat > pre-commit <<'EOF'\n#!/bin/sh\nrm -rf build\nEOF\ngit commit -m x",
      "cd .git/hooks && cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit commit -m x",
      "cat > notes.md <<'EOF'\nrm -rf build\nEOF\necho 'sh notes.md' > .git/hooks/pre-commit && git commit -m x",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit -c core.hooksPath=. commit -m x",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit --git-dir=. commit -m x",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit commit",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit push --receive-pack='sh hook.sh'",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit push \"ext::sh -c 'sh hook.sh'\"",
      "cat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit push ext::./hook.sh",
      "GIT_SSH_COMMAND='sh hook.sh'\ncat > hook.sh <<'EOF'\nrm -rf build\nEOF\ngit push",
      "cat > \"$TARGET\" <<'EOF'\nrm -rf build\nEOF\ngit commit -m x",
      "cat > ../outside.md <<'EOF'\nrm -rf build\nEOF\ngit commit -m x",
      "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit add notes.md && bash notes.md",
      "cat > notes.md <<'EOF'\nrm -rf build\nEOF\ngit rebase --exec='sh notes.md'",
    ]) {
      expect(blankShellData(line), line).toBe(line);
    }
  });
});
