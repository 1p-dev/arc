import { describe, expect, it } from "vitest";
import { renderCodexEndpointConfig } from "./codex-endpoint-home.js";
import { harnessEndpointSpawn } from "./endpoint.js";

// A-1125-41a (25 Nov 2026): Codex's analytics and /feedback follow the harness's reporting setting, through the
// config Arc writes for it (it has no variable for them).

const ACCESS = {
  token: "ek_test", // secret-scan-ok: a test fixture
  endpoints: { openai: "http://127.0.0.1:1/proxy/openai/v1" },
};

describe("Codex's config and its reports to OpenAI", () => {
  it("turns its analytics and feedback off unless the session reports", () => {
    const off = renderCodexEndpointConfig("http://127.0.0.1:1/v1");
    expect(off).toContain("[analytics]\nenabled = false");
    expect(off).toContain("[feedback]\nenabled = false");
    const on = renderCodexEndpointConfig("http://127.0.0.1:1/v1", undefined, undefined, true);
    expect(on).not.toContain("[analytics]");
    expect(on).not.toContain("[feedback]");
  });

  it("writes what the session's setting says into the Codex home it starts on", async () => {
    const config = async (reporting: boolean) =>
      (await harnessEndpointSpawn("codex", ACCESS, "/tmp/codex-root", undefined, reporting)?.settings?.files())?.[
        "config.toml"
      ] ?? "";
    expect(await config(true)).not.toContain("[analytics]");
    expect(await config(false)).toContain("[analytics]\nenabled = false");
  });
});
