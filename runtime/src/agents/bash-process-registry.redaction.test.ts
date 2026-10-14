import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { resetKnownCredentialsForTests } from "../infra/exec-output-redaction.js";
import { appendOutput, drainSession, type ProcessSession } from "./bash-process-registry.js";

/**
 * local-ai #7: a credential the gateway holds never reaches a transcript
 * through a command's output, in whole chunks or split across two.
 */
const SECRET = "sk-platform-0123456789abcdef"; // secret-scan-ok -- fixture

function session(): ProcessSession {
  return {
    maxOutputChars: 100_000,
    aggregated: "",
    tail: "",
    totalOutputChars: 0,
    truncated: false,
    pendingStdout: [],
    pendingStderr: [],
  } as unknown as ProcessSession;
}

describe("exec output redaction in the process registry", () => {
  const saved = process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;
  beforeEach(() => {
    process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = SECRET;
    resetKnownCredentialsForTests();
  });
  afterEach(() => {
    if (saved === undefined) {
      delete process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY;
    } else {
      process.env.LLM_PROVIDER_PLAYER_ONE_API_KEY = saved;
    }
    resetKnownCredentialsForTests();
  });

  it("masks the value in a chunk before any buffer takes it", () => {
    const s = session();
    appendOutput(s, "stdout", `LLM_PROVIDER_PLAYER_ONE_API_KEY=${SECRET}\nPATH=/usr/bin\n`);
    expect(s.aggregated).toBe(
      "LLM_PROVIDER_PLAYER_ONE_API_KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\nPATH=/usr/bin\n",
    );
    expect(s.tail).not.toContain(SECRET);
    expect(drainSession(s).stdout).not.toContain(SECRET);
  });

  it("masks a value split across two chunks in the joined output", () => {
    const s = session();
    const cut = 10;
    appendOutput(s, "stdout", `KEY=${SECRET.slice(0, cut)}`);
    appendOutput(s, "stdout", `${SECRET.slice(cut)}\n`);
    expect(s.aggregated).toBe("KEY=[REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]\n");
    expect(s.tail).not.toContain(SECRET);
  });

  it("masks stderr too", () => {
    const s = session();
    appendOutput(s, "stderr", `error: bad key ${SECRET}`);
    expect(s.aggregated).toBe("error: bad key [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
    expect(drainSession(s).stderr).toBe("error: bad key [REDACTED:LLM_PROVIDER_PLAYER_ONE_API_KEY]");
  });
});
