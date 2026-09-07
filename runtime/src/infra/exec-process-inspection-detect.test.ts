// The process-inspection guard's rule, in both directions.
//
// The positives are the shapes that reach another process's secrets on the
// gateway host; the negatives are the everyday commands that must never cost an
// operator an approval. A false negative here hands an agent a sibling
// process's environment without asking; a false positive here is the failure
// the whole 0.3.206 release exists to stop, an operator answering cards for
// commands that were never dangerous.

import { describe, expect, it } from "vitest";
import { detectProcessInspection, listProcPaths } from "./exec-process-inspection-detect.js";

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
