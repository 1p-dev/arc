/**
 * One headless LibreOffice run, for the PowerPoint preview and a workspace
 * file's "Download as PDF".
 *
 * - The profile is seeded before the run (`seedSofficeProfile`): macros never
 *   run; `BlockUntrustedRefererLinks` refuses every link an untrusted document
 *   names on load, which is the control that stops a deck's `file://` linked
 *   picture or OLE object being read and embedded during conversion (a default
 *   LibreOffice follows them; checked against 24.2.7 for .pptx, .odp and .odt,
 *   N8); and every network fetch (a linked picture over http, an OLE link)
 *   goes to a proxy on a closed local port, so a document cannot reach the
 *   network or the instance's own services through the converter. Both the
 *   preview and "Download as PDF" convert through this one profile.
 * - The child gets a bare environment, never the gateway's: no runtime token,
 *   no provider keys, and the same dead proxy for anything that reads the
 *   standard variables.
 * - The deadline is `infra/timeout.ts`'s (`deadlineSignal`, since the run
 *   must outlive the abort until the process is gone). `soffice` is a wrapper
 *   that starts `soffice.bin`, which outlives a signal to the wrapper alone,
 *   so the run gets its own process group and the deadline kills the group.
 */
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { deadlineSignal } from "../../infra/timeout.js";

const DEAD_PROXY_HOST = "127.0.0.1";
const DEAD_PROXY_PORT = 9;
const DEAD_PROXY_URL = `http://${DEAD_PROXY_HOST}:${DEAD_PROXY_PORT}`;
/** What a run may print before it is cut off: LibreOffice says little, and nothing of it is kept. */
const MAX_OUTPUT_BYTES = 256 * 1024;

function prop(path: string, name: string, value: string): string {
  return `<item oor:path="${path}"><prop oor:name="${name}" oor:op="fuse"><value>${value}</value></prop></item>`;
}

/** `registrymodifications.xcu` for a throwaway profile (the settings above, in LibreOffice's own registry format). */
export const SOFFICE_PROFILE_SETTINGS = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<oor:items xmlns:oor="http://openoffice.org/2001/registry" xmlns:xs="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">',
  prop("/org.openoffice.Office.Common/Security/Scripting", "MacroSecurityLevel", "3"),
  prop("/org.openoffice.Office.Common/Security/Scripting", "DisableMacrosExecution", "true"),
  // Load-bearing: this refuses the links an untrusted document names, so a `file://` linked
  // picture or OLE object in a deck is not read and embedded during conversion (N8). The dead
  // proxy below covers only network links. `soffice-link-blocking.test.ts` pins it.
  prop("/org.openoffice.Office.Common/Security/Scripting", "BlockUntrustedRefererLinks", "true"),
  prop("/org.openoffice.Inet/Settings", "ooInetProxyType", "2"),
  prop("/org.openoffice.Inet/Settings", "ooInetHTTPProxyName", DEAD_PROXY_HOST),
  prop("/org.openoffice.Inet/Settings", "ooInetHTTPProxyPort", String(DEAD_PROXY_PORT)),
  prop("/org.openoffice.Inet/Settings", "ooInetHTTPSProxyName", DEAD_PROXY_HOST),
  prop("/org.openoffice.Inet/Settings", "ooInetHTTPSProxyPort", String(DEAD_PROXY_PORT)),
  prop("/org.openoffice.Inet/Settings", "ooInetFTPProxyName", DEAD_PROXY_HOST),
  prop("/org.openoffice.Inet/Settings", "ooInetFTPProxyPort", String(DEAD_PROXY_PORT)),
  prop("/org.openoffice.Inet/Settings", "ooInetNoProxy", ""),
  "</oor:items>",
  "",
].join("\n");

/** Write the settings into a fresh profile directory, the one `-env:UserInstallation` names. */
export async function seedSofficeProfile(profileDir: string): Promise<void> {
  const userDir = join(profileDir, "user");
  await mkdir(userDir, { recursive: true, mode: 0o700 });
  await writeFile(join(userDir, "registrymodifications.xcu"), SOFFICE_PROFILE_SETTINGS, { mode: 0o600 });
}

/** The arguments of one conversion to PDF, the same for every caller. */
export function sofficePdfArgs(profileUrl: string, outDir: string, inputPath: string): string[] {
  return [
    "--headless",
    "--nologo",
    "--nodefault",
    "--nolockcheck",
    "--nofirststartwizard",
    `-env:UserInstallation=${profileUrl}`,
    "--convert-to",
    "pdf",
    "--outdir",
    outDir,
    inputPath,
  ];
}

/** The environment of a run: enough for the wrapper script, the work directory as home, the dead proxy. */
export function sofficeEnv(workDir: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    HOME: workDir,
    TMPDIR: workDir,
    LANG: "C.UTF-8",
    http_proxy: DEAD_PROXY_URL,
    https_proxy: DEAD_PROXY_URL,
    HTTP_PROXY: DEAD_PROXY_URL,
    HTTPS_PROXY: DEAD_PROXY_URL,
    no_proxy: "",
  };
}

function killGroup(pid: number | undefined): void {
  if (pid === undefined) {
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // The group is already gone.
  }
}

/**
 * Run `executable` with `args` until it exits. At the deadline, or when the
 * caller's `signal` aborts, its process group is killed and this rejects with
 * the reason (a `TimeoutError` at the deadline) once the process has exited,
 * so the caller can remove the work directory knowing nothing still writes to
 * it. A non-zero exit rejects. `env` defaults to the bare environment rooted
 * at `cwd`.
 */
export async function runSoffice(
  executable: string,
  args: string[],
  options: { timeoutMs: number; cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal },
): Promise<void> {
  const deadline = deadlineSignal({
    timeoutMs: options.timeoutMs,
    signal: options.signal,
    label: "LibreOffice conversion",
  });
  try {
    deadline.signal.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, args, {
        cwd: options.cwd,
        env: options.env ?? sofficeEnv(options.cwd),
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = 0;
      const count = (chunk: Buffer) => {
        output += chunk.length;
        if (output > MAX_OUTPUT_BYTES) {
          killGroup(child.pid);
        }
      };
      child.stdout?.on("data", count);
      child.stderr?.on("data", count);
      const onAbort = () => killGroup(child.pid);
      deadline.signal.addEventListener("abort", onAbort, { once: true });
      child.on("error", (error) => {
        deadline.signal.removeEventListener("abort", onAbort);
        reject(error);
      });
      // `exit`, not `close`: a straggler holding the output pipes open must not keep the run waiting.
      child.on("exit", (code, killedBy) => {
        deadline.signal.removeEventListener("abort", onAbort);
        if (deadline.signal.aborted) {
          reject(deadline.signal.reason);
        } else if (code === 0) {
          resolve();
        } else {
          reject(new Error(`LibreOffice exited with ${killedBy ?? `code ${String(code)}`}`));
        }
      });
    });
  } finally {
    deadline.clear();
  }
}
