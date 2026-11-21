import { describe, expect, it } from "vitest";
import { validateConfigObject } from "./config.js";
import { FIELD_HELP } from "./schema.help.js";
import { FIELD_LABELS } from "./schema.labels.js";

describe("config schema regressions", () => {
  // #888 step 2: the operator's per-provider thinking replay switch, on its own,
  // without an endpoint definition for the provider.
  it("accepts models.thinkingReplayByProvider and rejects a non-boolean value", () => {
    expect(validateConfigObject({ models: { thinkingReplayByProvider: { anthropic: true } } }).ok).toBe(true);
    expect(validateConfigObject({ models: { thinkingReplayByProvider: { anthropic: "yes" } } }).ok).toBe(false);
  });

  it("accepts nested telegram groupPolicy overrides", () => {
    const res = validateConfigObject({
      channels: {
        telegram: {
          groups: {
            "-1001234567890": {
              groupPolicy: "open",
              topics: {
                "42": {
                  groupPolicy: "disabled",
                },
              },
            },
          },
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("reads a stored memorySearch and memory backend as absent, never refusing the config, and the boot's migration removes them", () => {
    const res = validateConfigObject({
      memory: { backend: "qmd", citations: "off" },
      agents: { defaults: { memorySearch: { provider: "mistral", fallback: "voyage" } } },
    });
    expect(res.ok).toBe(true);
    expect(res.ok ? JSON.stringify(res.config) : "").not.toContain("memorySearch");
    expect(res.ok ? res.config.memory : undefined).toEqual({ citations: "off" });
  });

  it("accepts safe iMessage remoteHost", () => {
    const res = validateConfigObject({
      channels: {
        imessage: {
          remoteHost: "bot@gateway-host",
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("accepts channels.whatsapp.enabled", () => {
    const res = validateConfigObject({
      channels: {
        whatsapp: {
          enabled: true,
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("rejects unsafe iMessage remoteHost", () => {
    const res = validateConfigObject({
      channels: {
        imessage: {
          remoteHost: "bot@gateway-host -oProxyCommand=whoami",
        },
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues[0]?.path).toBe("channels.imessage.remoteHost");
    }
  });

  it("accepts iMessage attachment root patterns", () => {
    const res = validateConfigObject({
      channels: {
        imessage: {
          attachmentRoots: ["/Users/*/Library/Messages/Attachments"],
          remoteAttachmentRoots: ["/Volumes/relay/attachments"],
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("accepts string values for agents defaults model inputs", () => {
    const res = validateConfigObject({
      agents: {
        defaults: {
          model: "anthropic/claude-opus-4-6",
          imageModel: "openai/gpt-4.1-mini",
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("accepts the pdf limits", () => {
    const res = validateConfigObject({
      agents: {
        defaults: {
          pdfMaxBytesMb: 12,
          pdfMaxPages: 25,
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("rejects non-positive pdf limits", () => {
    const res = validateConfigObject({
      agents: {
        defaults: {
          pdfMaxBytesMb: 0,
          pdfMaxPages: 0,
        },
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues.some((issue) => issue.path.includes("agents.defaults.pdfMax"))).toBe(true);
    }
  });

  it("rejects relative iMessage attachment roots", () => {
    const res = validateConfigObject({
      channels: {
        imessage: {
          attachmentRoots: ["./attachments"],
        },
      },
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.issues[0]?.path).toBe("channels.imessage.attachmentRoots.0");
    }
  });

  it("accepts browser.extraArgs for proxy and custom flags", () => {
    const res = validateConfigObject({
      browser: {
        extraArgs: ["--proxy-server=http://127.0.0.1:7890"],
      },
    });

    expect(res.ok).toBe(true);
  });

  it("rejects browser.extraArgs with non-array value", () => {
    const res = validateConfigObject({
      browser: {
        extraArgs: "--proxy-server=http://127.0.0.1:7890" as unknown,
      },
    });

    expect(res.ok).toBe(false);
  });

  it("accepts signal accountUuid for loop protection", () => {
    const res = validateConfigObject({
      channels: {
        signal: {
          accountUuid: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("accepts telegram actions editMessage and createForumTopic", () => {
    const res = validateConfigObject({
      channels: {
        telegram: {
          actions: {
            editMessage: true,
            createForumTopic: false,
          },
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  it("accepts discovery.wideArea.domain for unicast DNS-SD", () => {
    const res = validateConfigObject({
      discovery: {
        wideArea: {
          enabled: true,
          domain: "player-one.internal",
        },
      },
    });

    expect(res.ok).toBe(true);
  });

  // Lane G of the harness agents round removed what read these (machine seat
  // keys; `/acp spawn` and sessions_spawn's ACP threads). The schema is strict,
  // so an old config carrying them must still load, and its help says so.
  it("loads an old config with the fields nothing reads any more, and labels them unused", () => {
    const res = validateConfigObject({
      gateway: { apiKeys: { seatKeys: true } },
      channels: {
        discord: { threadBindings: { spawnAcpSessions: true } },
        telegram: { threadBindings: { spawnAcpSessions: false } },
      },
    });
    expect(res.ok).toBe(true);
    for (const key of [
      "gateway.apiKeys.seatKeys",
      "channels.discord.threadBindings.spawnAcpSessions",
      "channels.telegram.threadBindings.spawnAcpSessions",
    ]) {
      expect(FIELD_LABELS[key], key).toMatch(/\(unused\)$/);
      expect(FIELD_HELP[key], key).toMatch(/^Accepted so older configs still load; nothing reads it/);
    }
  });
});
