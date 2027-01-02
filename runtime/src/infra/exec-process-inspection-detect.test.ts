// The process-inspection guard's rule, in both directions.
//
// The positives are the shapes that reach another process's secrets on the
// gateway host; the negatives are the everyday commands that must never cost an
// operator an approval. A false negative here hands an agent a sibling
// process's environment without asking; a false positive here is the failure
// the whole 0.3.206 release exists to stop, an operator answering cards for
// commands that were never dangerous.

import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectGatewayDiagnosticsAccess,
  detectProcessInspection,
  listProcPaths,
} from "./exec-process-inspection-detect.js";

const CAUGHT: Array<[string, string, string]> = [
  ["a literal pid's environment", "cat /proc/1234/environ", "proc-other-process-read"],
  ["every process's environment by glob", "cat /proc/*/environ", "proc-other-process-read"],
  ["a numeric glob over command lines", "grep -a . /proc/[0-9]*/cmdline", "proc-other-process-read"],
  ["a pid from a command substitution", "cat /proc/$(pgrep -f gateway)/environ", "proc-other-process-read"],
  ["a pid from a variable", "cat /proc/$PID/maps", "proc-other-process-read"],
  ["a pid from a braced variable", "cat /proc/${TARGET}/cmdline", "proc-other-process-read"],
  ["an xargs placeholder", "ps aux | xargs -I{} cat /proc/{}/environ", "proc-other-process-read"],
  ["another process's memory", "dd if=/proc/42/mem of=/tmp/dump", "proc-other-process-read"],
  ["another process's open descriptors", "ls -l /proc/999/fd", "proc-other-process-read"],
  [
    "a read through a language runtime",
    `python3 -c "print(open('/proc/1/environ').read())"`,
    "proc-other-process-read",
  ],
  ["a tracer attached to a pid", "strace -p 1234", "process-attach-tool"],
  ["a debugger attached to a pid", "sudo gdb -p 1234", "process-attach-tool"],
  ["a core dump of a running process", "gcore 1234", "process-attach-tool"],
  ["a memory map dump", "pmap 1234", "process-attach-tool"],
  ["a tracer behind a chain operator", "npm run build && ltrace -p 77", "process-attach-tool"],
  ["a recursive grep over /proc", "grep -r environ /proc", "proc-recursive-sweep"],
  ["a find over /proc", "find /proc -name environ", "proc-recursive-sweep"],
];

const ALLOWED: Array<[string, string]> = [
  ["its own environment", "cat /proc/self/environ"],
  ["its own memory map", "cat /proc/self/maps"],
  ["its own descriptors", "ls /proc/self/fd"],
  ["the thread-self alias", "cat /proc/thread-self/status"],
  ["the invoking shell's own pid", "cat /proc/$$/environ"],
  ["system-wide processor information", "cat /proc/cpuinfo"],
  ["system-wide memory information", "cat /proc/meminfo"],
  ["the load average", "cat /proc/loadavg"],
  ["a plain process listing", "ps aux"],
  ["a process listing with a filter", "ps -ef | grep node"],
  ["listing /proc itself", "ls /proc"],
  ["a repository search", "grep -r TODO src/"],
  ["a find outside /proc", "find . -name environ"],
  ["a build", "npm run build"],
  ["a test run", "pnpm test -- src/foo.test.ts"],
  ["a git status", "git status"],
  ["prose naming a tracer", `echo "strace is useful for debugging"`],
  ["prose naming a debugger", "echo gdb"],
  ["an empty command", "   "],
];

describe("detectProcessInspection", () => {
  it.each(CAUGHT)("catches %s", (_label, command, pattern) => {
    const result = detectProcessInspection(command);
    expect(result.detected).toBe(true);
    expect(result.matchedPatterns).toContain(pattern);
    expect(result.reasons.length).toBeGreaterThan(0);
  });

  it.each(ALLOWED)("allows %s", (_label, command) => {
    const result = detectProcessInspection(command);
    expect(result).toEqual({ detected: false, reasons: [], matchedPatterns: [] });
  });

  it("does not mistake a longer name for a sensitive /proc entry", () => {
    expect(detectProcessInspection("cat /proc/12/environment-notes").detected).toBe(false);
    expect(detectProcessInspection("cat /proc/12/statusline").detected).toBe(false);
  });

  it("catches a sensitive entry even when a self path is in the same command", () => {
    // The self read is not a reason to wave the sibling read through.
    const result = detectProcessInspection("cat /proc/self/status && cat /proc/1234/environ");
    expect(result.detected).toBe(true);
    expect(result.matchedPatterns).toContain("proc-other-process-read");
  });

  it("does not treat a recursive read of its own /proc tree as a sweep", () => {
    expect(detectProcessInspection("grep -r . /proc/self/").detected).toBe(false);
  });

  it("declines to scan a command past the length ceiling rather than refusing it", () => {
    // The obfuscation guard owns the over-long command; this one must not add a
    // second, differently worded refusal for the same input.
    const result = detectProcessInspection(`echo ${"a".repeat(10_001)}`);
    expect(result.detected).toBe(false);
  });

  it("reports every /proc path a command names", () => {
    expect(listProcPaths("cat /proc/self/status /proc/1/environ /proc/cpuinfo")).toEqual([
      "/proc/self/status",
      "/proc/1/environ",
      "/proc/cpuinfo",
    ]);
  });
});

describe("detectGatewayDiagnosticsAccess", () => {
  let root = "";
  let homeDir = "";
  let stateDir = "";
  let diagnosticsDir = "";
  let snapshotsDir = "";
  let snapshotFile = "";
  let workdir = "";
  let env: NodeJS.ProcessEnv;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "player-one-diag-detect-"));
    homeDir = path.join(root, "home");
    stateDir = path.join(homeDir, ".1p");
    diagnosticsDir = path.join(stateDir, "diagnostics");
    snapshotsDir = path.join(diagnosticsDir, "heapsnapshots");
    snapshotFile = path.join(snapshotsDir, "heap-1.heapsnapshot");
    workdir = path.join(root, "workspace");

    await fs.mkdir(snapshotsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(path.join(stateDir, "workspace"), { recursive: true });
    await fs.mkdir(path.join(stateDir, "projects", "notes"), { recursive: true });
    await fs.mkdir(path.join(stateDir, "jobs"), { recursive: true });
    await fs.mkdir(path.join(workdir, "src", "diagnostics"), { recursive: true });
    await fs.mkdir(path.join(workdir, "nested"), { recursive: true });
    await fs.writeFile(snapshotFile, '{"snapshot":{}}', { mode: 0o600 });
    await fs.writeFile(path.join(workdir, "src", "diagnostics", "notes.txt"), "ok\n");

    await fs.symlink(diagnosticsDir, path.join(workdir, "diag-link"));
    await fs.symlink(snapshotFile, path.join(workdir, "snap-link"));
    await fs.symlink(path.join(workdir, "snap-link"), path.join(workdir, "chained-link"));
    await fs.symlink(path.join(snapshotsDir, "future.heapsnapshot"), path.join(workdir, "dangling-link"));
    await fs.symlink(diagnosticsDir, path.join(workdir, "nested", "inner-diag-link"));
    await fs.symlink(stateDir, path.join(workdir, "state-link"));
    await fs.mkdir(path.join(stateDir, "workspaces", "proj"), { recursive: true });
    await fs.symlink(path.join(stateDir, "workspaces", "proj"), path.join(workdir, "ws-link"));

    env = { ...process.env, HOME: homeDir, PLAYER_ONE_STATE_DIR: stateDir };
  });

  afterEach(async () => {
    if (root) {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  const check = (command: string, customWorkdir = workdir) =>
    detectGatewayDiagnosticsAccess({
      command,
      workdir: customWorkdir,
      env,
      homedir: () => homeDir,
    });

  it("catches direct, archive, symlink, and heap-snapshot reads targeting <stateDir>/diagnostics", () => {
    const caught = [
      "cat ~/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cat $HOME/.1p/diagnostics/heapsnapshots/*",
      "cat $PLAYER_ONE_STATE_DIR/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      `cat ${snapshotFile}`,
      `cp ${snapshotFile} /tmp/stolen.heapsnapshot`,
      `cp -r ${diagnosticsDir} /tmp/stolen-dir`,
      `tar czf /tmp/out.tgz ${diagnosticsDir}`,
      "tar czf /tmp/out.tgz ~/.1p/diagnostics",
      `tar -C ${stateDir} -cf /tmp/out.tar diagnostics`,
      "tar czf /tmp/out.tgz ~/.1p",
      "tar czf /tmp/out.tgz ~/.1p/*",
      "cd ~/.1p && tar czf /tmp/out.tgz *",
      "tar czf /tmp/out.tgz state-link",
      "cp -r state-link /tmp/stolen-state",
      "cp -r ~/.1p/* /tmp/stolen-state",
      "cd ~/.1p && cp -r * /tmp/stolen-state",
      "cp -rt /tmp/stolen-state ~/.1p",
      "cp -rt/tmp/stolen-state ~/.1p",
      "rsync -a ~/.1p /tmp/stolen-state",
      "rsync -a ~/.1p/* /tmp/stolen-state",
      "cd ~/.1p && rsync -a * /tmp/stolen-state",
      "zip -r /tmp/out.zip ~/.1p/*",
      "cd ~/.1p && zip -r /tmp/out.zip *",
      // Recursive content searches and find -exec over the whole state dir or diagnostics symlink
      'grep -r "token" ~/.1p',
      'grep -rn "Bearer" ~/.1p',
      `grep -R "secret" ${stateDir}`,
      'rg -a -u "token" ~/.1p',
      'rg "token" ~/.1p',
      'cd ~/.1p && grep -r "token" .',
      'cd ~/.1p && grep -r "token"',
      'cd ~/.1p && rg "token" .',
      'cd ~/.1p && rg "token"',
      'grep -r "token" nested',
      'rg "token" nested',
      "find ~/.1p -type f -exec cat {} +",
      "cd ~/.1p && find . -type f -exec cat {} +",
      "cd ~/.1p && find -type f -exec cat {} +",
      "find nested -type f -exec cat {} +",
      "cat diag-link/heapsnapshots/heap-1.heapsnapshot",
      "cat diag-link/heapsnapshots/*",
      "cat<diag-link/heapsnapshots/heap-1.heapsnapshot",
      "cat snap-link",
      "cat chained-link",
      "cat dangling-link",
      "cp -L snap-link /tmp/stolen.heapsnapshot",
      "tar czhf /tmp/out.tgz diag-link",
      "tar czhf /tmp/out.tgz nested",
      "tar -C nested -chf /tmp/out.tgz .",
      "cd ~/.1p && cat diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cd ~/.1p/diagnostics && ls -la",
      "sh -c 'cat diag-link/heapsnapshots/heap-1.heapsnapshot'",
      'eval "cat diag-link/heapsnapshots/heap-1.heapsnapshot"',
      `python3 -c "print(open('${snapshotFile}').read())"`,
      "cat ws-link/../../diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cat ~/.1p/{diagnostics,other}/heapsnapshots/heap-1.heapsnapshot",
      // Explicit heap-snapshot reads/searches directed at the state dir or home
      "cat ~/.1p/*/*/*.heapsnapshot",
      "cat ~/.1p/**/*.heapsnapshot",
      "cat ~/.*/*/*/*.heapsnapshot",
      "cat $(find ~/.1p -name '*.heapsnapshot')",
      "cat $(find ~ -name '*.heapsnapshot')",
      "find ~ -name '*.heapsnapshot' -exec cat {} +",
      "cat ~/.1p/$(echo diagnostics)/heapsnapshots/heap-1.heapsnapshot",
      "cp $(find $PLAYER_ONE_STATE_DIR -name '*.heapsnapshot') /tmp/stolen",
      "DIR=~/.1p; cat $(printf '%s/diagnostics/heapsnapshots/heap-1.heapsnapshot' \"$DIR\")",
      "cat `find ~/.1p -name '*.heapsnapshot'`",
      // Plain variable / OLDPWD / parameter expansion / ln naming diagnostics
      "H=~/.1p; cat $H/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "H=~; cat $H/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      'set -- ~/.1p; cat "$1/diagnostics/heapsnapshots/heap-1.heapsnapshot"',
      'for h in $HOME; do cat "$h/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot"; done',
      "cd ~/.1p && cd /tmp && cat $OLDPWD/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cd ~/.1p && cd /tmp && cat ~-/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cd ~/.1p && cd /tmp && cd - && cat diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "cat ${HOME:-/tmp}/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "ln -s ~ ./h && cat ./h/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot",
      "ln -s ~/.1p/diagnostics ./d",
      // file:// URLs naming diagnostics
      `curl file://${snapshotFile}`,
      `curl file://${stateDir}/%64iagnostics/heapsnapshots/heap-1.heapsnapshot`,
      "curl file://$HOME/.1p/diagnostics/heapsnapshots/heap-1.heapsnapshot",
    ];

    for (const command of caught) {
      const res = check(command);
      expect(res.detected, `expected to catch: ${command}`).toBe(true);
      expect(res.matchedPatterns).toContain("gateway-diagnostics-read");
    }

    // ~+/.. and ~- (OLDPWD) reaching diagnostics, and relative `..` from default workspace
    const defaultWorkspace = path.join(stateDir, "workspace");
    const projectWorkspace = path.join(stateDir, "workspaces", "proj");
    expect(check("cat ~+/../../diagnostics/heapsnapshots/heap-1.heapsnapshot", projectWorkspace).detected).toBe(true);
    expect(check("tar czf /tmp/out.tgz ../*", defaultWorkspace).detected).toBe(true);
    expect(check("cd .. && cat */*/*.heapsnapshot", defaultWorkspace).detected).toBe(true);
    expect(check("cat ../*/*/*.heapsnapshot", defaultWorkspace).detected).toBe(true);
    expect(check("cd .. && find . -name '*.heapsnapshot' -exec cat {} +", defaultWorkspace).detected).toBe(true);
    expect(check("cat $(find .. -name '*.heapsnapshot')", defaultWorkspace).detected).toBe(true);
    expect(
      detectGatewayDiagnosticsAccess({
        command: "cat ~-/../../diagnostics/heapsnapshots/heap-1.heapsnapshot",
        workdir,
        env: { ...env, OLDPWD: projectWorkspace }, // secret-scan-ok -- shell OLDPWD path
        homedir: () => homeDir,
      }).detected,
    ).toBe(true);
  });

  it("catches any command whose workdir itself resolves inside <stateDir>/diagnostics", () => {
    const direct = check("ls -la", snapshotsDir);
    expect(direct.detected).toBe(true);
    const viaSymlink = check("ls -la", path.join(workdir, "diag-link"));
    expect(viaSymlink.detected).toBe(true);
  });

  it("allows ordinary workspace, project, and state-dir reads, listings, and loops", () => {
    const projectWorkspace = path.join(stateDir, "workspaces", "proj");
    const allowed = [
      // First-chat workspace & projects listing from the state dir with a `-path` wildcard filter
      `cd ${stateDir} && find workspace projects -type f -not -path '*/.git/*' 2>/dev/null | head -80`,
      "cd ~/.1p && find workspace projects -type f -not -path '*/.git/*' 2>/dev/null | head -80",
      "find ~/.1p/workspace ~/.1p/projects -type f -not -path '*/.git/*' 2>/dev/null | head -80",
      "cd ~/.1p && find workspace -name '*.md'",
      "cd ~/.1p && ls -la workspace projects",
      "cd ~/.1p && ls *",
      "cd ~/.1p && grep -r 'notes' workspace projects",
      "cd ~/.1p && rg --glob '!*.git*' TODO workspace projects",
      'cd ~/.1p && find workspace projects -type f | rg "notes"',
      'grep "agents" ~/.1p/1p.json',
      "cd ~/.1p && find workspace projects -type f -not -path '*/.git/*' -exec head -1 {} +",
      "echo $(date) >> ~/.1p/workspace/notes.md",
      'DIR=~/.1p/projects/notes; ls "$DIR"',
      'for f in ~/.1p/workspace/*.md; do head -5 "$f"; done',
      `python3 -c "import os; print(os.listdir('${stateDir}/workspace'))"`,
      `python3 -c "import json; print(json.load(open('${stateDir}/1p.json'))['agents'][0])"`,
      `curl file://${stateDir}/workspace/index.html`,
      "cat ~/.1p/workspace/debug.heapsnapshot",
      "cat ~/.1p/projects/notes/debug.heapsnapshot",
      "tar -C ~/.1p -cf /tmp/ws.tar workspace",
      "cd ~/.1p && tar --exclude='*/.git/*' -cf /tmp/ws.tar workspace",
      "cd ~/.1p && tar --exclude '*/.git/*' -cf /tmp/ws.tar workspace",
      "cd ~/.1p && zip -r /tmp/ws.zip workspace -x '*/.git/*'",
      "cp /tmp/note.txt ~/.1p/",
      "cp -r /tmp/mydir ~/.1p/",
      "cp -rt ~/.1p/ /tmp/mydir",
      "rsync -a /tmp/mydir ~/.1p/",
      // Six read-only sqlite3 loop shapes over the state dir
      'for f in ~/.1p/jobs/*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'for f in ~/.1p/*/*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'cd ~/.1p && for f in jobs/*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'cd ~/.1p && for f in */*.db; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'for f in $(ls ~/.1p/jobs/*.db); do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'O=$HOME/.1p/jobs/orchestration.db; sqlite3 -readonly "$O" "SELECT 1;"',
      'find ~/.1p -maxdepth 2 -name "*.db" | while read f; do sqlite3 -readonly "$f" "SELECT 1;"; done',
      'sqlite3 -readonly ~/.1p/jobs/orchestration.db "SELECT 1;"',
      // Unrelated workspace diagnostics and everyday commands
      "cat src/diagnostics/notes.txt",
      "cat src/diagnostics/*.txt",
      "cp src/diagnostics/notes.txt /tmp/notes.txt",
      "tar czf /tmp/src.tgz src/diagnostics",
      "ls -la src",
      'echo "diagnostics check passed"',
      "cat /proc/self/environ",
      "git status",
      "cat ~/.1p/workspaces/proj/*.txt",
      "echo $(date) > ~/.1p/workspaces/proj/log.txt",
      "cat $(echo src/diagnostics/notes.txt)",
      "echo 'export FOO=bar' > /tmp/env.sh && source /tmp/env.sh",
      "eval 'echo hello'",
      "python3 -c \"import glob; print(glob.glob('src/diagnostics/*.txt'))\"",
      `python3 -c "import glob; print(glob.glob('${stateDir}/workspaces/proj/*.txt'))"`,
      "ln -s src/diagnostics/notes.txt /tmp/notes-link && cat /tmp/notes-link",
      "ln -s ~/.1p/workspace/a.md ~/.1p/workspace/b.md",
      "H=src/diagnostics; cat $H/notes.txt",
      'for f in src/diagnostics/*.txt; do cat "$f"; done',
      'for f in ~/.1p/workspaces/proj/*.txt; do cat "$f"; done',
      "cd /tmp && cat ~-/notes.txt",
    ];

    for (const command of allowed) {
      const res = check(command, projectWorkspace);
      expect(res.detected, `expected to allow: ${command}`).toBe(false);
    }
  });

  it("never throws on jq bracket syntax or malformed glob character classes", () => {
    const jqConfigRead = `echo '--- man dockerd: reload list'; (man -P cat dockerd 2>/dev/null || zcat /usr/share/man/man8/dockerd.8.gz 2>/dev/null) | col -b 2>/dev/null | grep -n -i -A22 'reload behavior\\|can be reloaded\\|can be reconfigured' | cut -c1-200 | head -45; echo '--- man present?'; ls -la /usr/share/man/man8/dockerd* 2>&1 | head -3; echo '--- sandbox extraHosts in config (key only)'; jq -c '{defaults: (.agents.defaults.sandbox.docker.extraHosts // null), agents: [(.agents.list // [])[]? | select(.sandbox.docker.extraHosts != null) | .id]}' ${homeDir}/.1p/1p.json 2>&1 | head -3`;
    expect(() => check(jqConfigRead)).not.toThrow();
    expect(check(jqConfigRead).detected).toBe(false);

    // Unescaped regex metacharacters inside brackets and invalid ranges (like [z-a]) must never throw.
    for (const command of [
      "echo '[])[]?'",
      "echo '[()[]{}^$.+*?|\\\\]'",
      "ls '[z-a]' '[!]' '[]'",
      `ls '${stateDir}/[z-a]/file'`,
    ]) {
      expect(() => check(command), command).not.toThrow();
      expect(check(command).detected, command).toBe(false);
    }
  });
});
