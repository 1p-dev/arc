import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SANDBOX_PINNED_MUTATION_SCRIPT } from "../../runtime/src/agents/sandbox/fs-bridge-mutation-helper.js";
import { SANDBOX_PINNED_READ_SCRIPT } from "../../runtime/src/agents/sandbox/fs-bridge-pinned-read.js";
import { SANDBOX_CONVERSION_SCRIPT } from "../../runtime/src/agents/tools/summarise-file-sandbox-conversion.js";

/**
 * A tenant image must run, inside a jail session, every command the runtime
 * sends a jail. summarise_file converts a jailed agent's documents in its jail
 * under prlimit, timeout and nice with MarkItDown or pdftotext, and the fs
 * bridge reads and writes through `python3 -I` helpers. Each refuses when its
 * command is missing, which is right, but on a tenant that refusal is the
 * first anyone hears of a broken image: a visitor's file fails. The Dockerfile
 * therefore checks them at build time, as the jail sees them, and these pins
 * keep that check's list in step with the scripts that need the commands.
 */
const dockerfile = readFileSync(new URL("../../Dockerfile", import.meta.url), "utf-8");
const start = readFileSync(new URL("../../ops/deploy/start.sh", import.meta.url), "utf-8");

const JAIL_CHECK_LOOP = /for jail_command in ([^;]+); do/u;

function jailCheckRun(): string {
  const begin = dockerfile.indexOf("RUN setpriv --reuid=65534");
  expect(begin, "the Dockerfile's jail-session check is missing").toBeGreaterThan(0);
  return dockerfile.slice(begin, dockerfile.indexOf("\n\n", begin));
}

function checkedCommands(): string[] {
  const loop = JAIL_CHECK_LOOP.exec(jailCheckRun());
  expect(loop, "the jail-session check has no command loop").not.toBeNull();
  return loop![1].trim().split(/\s+/u);
}

/** The commands the conversion script refuses without, and the converters it tries. */
function conversionCommands(): string[] {
  const confinement = /for tool in ([^;]+); do/u.exec(SANDBOX_CONVERSION_SCRIPT);
  expect(confinement, "the conversion script no longer names its confinement tools").not.toBeNull();
  const converters = [...SANDBOX_CONVERSION_SCRIPT.matchAll(/command -v (\w+) >\/dev\/null/gu)].map((m) => m[1]);
  expect(converters).toContain("markitdown");
  return [...confinement![1].trim().split(/\s+/u), ...converters];
}

/** The interpreter the pinned read and write helpers run under. */
function helperCommands(): string[] {
  return [SANDBOX_PINNED_READ_SCRIPT, SANDBOX_PINNED_MUTATION_SCRIPT].map((script) => {
    const interpreter = /^(\S+) -I \/dev\/fd\/3/mu.exec(script);
    expect(interpreter, "a pinned helper no longer runs isolated from fd 3").not.toBeNull();
    return interpreter![1];
  });
}

describe("the image runs every command a jail session needs", () => {
  it("checks each command the conversion script and the pinned helpers run", () => {
    const checked = checkedCommands();
    const needed = [...new Set([...conversionCommands(), ...helperCommands()])];
    const missing = needed.filter((command) => !checked.includes(command));
    expect(missing, `the Dockerfile's jail-session check misses: ${missing.join(", ")}`).toEqual([]);
  });

  it("checks them as a jail sees them: another uid, sshd's default PATH and nothing else", () => {
    const run = jailCheckRun();
    expect(run).toContain("setpriv --reuid=65534 --regid=65534 --clear-groups");
    expect(run).toContain("env -i PATH=/usr/local/bin:/usr/bin:/bin:/usr/games ");
    // That PATH is the jail's only because sshd sets it without PAM; with PAM
    // on, pam_env would set another and this check would test the wrong one.
    expect(dockerfile).toMatch(/50-sandbox\.conf/u);
    expect(dockerfile).toContain("UsePAM no");
    // Running the converter, not only finding it, proves its venv readable by
    // a uid that does not own it.
    expect(run).toContain("markitdown --help");
  });

  it("starts as root, so start.sh runs sshd and the jail provisioning and drops only the gateway to node", () => {
    // The shipped image is the final stage plus the document-runtime stage it
    // derives from; a USER in either would start the container as that user.
    const shippedStages = dockerfile.indexOf("\nFROM ${RUNTIME_NODE_IMAGE} AS document-runtime");
    expect(shippedStages).toBeGreaterThan(0);
    expect(dockerfile).toMatch(/\nFROM document-runtime AS final-runtime/u);
    expect(dockerfile.slice(shippedStages)).not.toMatch(/^USER\s/mu);
    expect(dockerfile).toContain("node ALL=(root) NOPASSWD: /usr/local/bin/sandbox-agent"); // secret-scan-ok: sudoers directive, not a secret
    expect(start).toContain("/usr/sbin/sshd -D -e &");
    expect(start).toMatch(/su -s \/bin\/sh node -c "exec env [^"]*node \/app\/1p\.mjs gateway/u);
  });
});
