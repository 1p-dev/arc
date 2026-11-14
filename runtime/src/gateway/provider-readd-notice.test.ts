import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cancelOperatorRequestByDedupeKey, getOperatorRequest, notifyOpenChat } from "../channels/operator/registry.js";
import {
  closeOrchestrationDb,
  getOrchestrationDb,
  setOrchestrationDbPathForTests,
} from "../player-one-db/orchestration-store.js";
import type { RetiredSetting } from "./provider-readd-check.js";
import {
  PROVIDER_READD_DEDUPE_KEY,
  PROVIDER_READD_SKILL,
  type ProviderReaddDeps,
  runProviderReaddCheck,
} from "./provider-readd-notice.js";
import { captureRetiredProviderSettings, parseReaddRecord, readdRecordFile } from "./provider-readd-record.js";
import type { ModelPurposesPayload, PurposeAnswer } from "./server-methods/model-purposes.js";

// The re-add notice against the real operator registry, over an in-memory
// database, and a real record file in a temporary state directory: one bell
// notice with its key, never two, raised again only for something new, and
// taken out of the bell once nothing is missing.

/** Not a key: only its absence from what is written is checked. */
const apiKey = "fixture-memory-key-value"; // secret-scan-ok: fake fixture

let root = "";
let recordFile = "";

beforeEach(() => {
  setOrchestrationDbPathForTests(":memory:");
  root = fs.mkdtempSync(path.join(os.tmpdir(), "provider-readd-"));
  recordFile = path.join(root, "provider-readd-notice.json");
});

afterEach(() => {
  closeOrchestrationDb();
  setOrchestrationDbPathForTests(null);
  fs.rmSync(root, { recursive: true, force: true });
});

type Row = { id: string; status: string; action: string | null; dedupeKey: string | null; cancelReason: string | null };

function bell(): Row[] {
  return getOrchestrationDb()
    .prepare("SELECT id, status, action, dedupeKey, cancelReason FROM operator_requests ORDER BY createdAt, id")
    .all() as Row[];
}

function pending(): Row[] {
  return bell().filter((row) => row.status === "pending");
}

function purposes(embedding: PurposeAnswer): ModelPurposesPayload {
  const empty: PurposeAnswer = { providers: [] };
  return {
    revision: 1,
    purposes: {
      "image-generation": empty,
      "image-description": empty,
      "video-description": empty,
      "web-search": empty,
      "audio-description": empty,
      transcription: empty,
      "realtime-transcription": empty,
      speech: empty,
      narration: empty,
      "realtime-voice": empty,
      embedding,
      judgement: empty,
    },
  };
}

const VOYAGE_LOST: PurposeAnswer = {
  providers: [
    {
      provider: "voyage",
      rows: [],
      usable: false,
      reason: "not-connected",
      current: { saved: "voyage-3", status: "current" },
    },
  ],
};
const VOYAGE_BACK: PurposeAnswer = {
  providers: [{ provider: "voyage", rows: [], usable: true, current: { saved: "voyage-3", status: "current" } }],
};

function deps(state: { embedding: PurposeAnswer }): ProviderReaddDeps {
  return {
    ...readdRecordFile(recordFile),
    purposes: () => purposes(state.embedding),
    isPending: (requestId) => getOperatorRequest(requestId)?.status === "pending",
    notify: (params) => notifyOpenChat(params),
    cancel: async (dedupeKey, reason) => {
      await cancelOperatorRequestByDedupeKey({ dedupeKey, reason });
    },
  };
}

/** The boot's capture against the same record file, with the agents' files the test names. */
function capture(raw: unknown, inAgentFiles: RetiredSetting[] = []): Promise<RetiredSetting[]> {
  return captureRetiredProviderSettings(raw, {
    ...readdRecordFile(recordFile),
    retiredInAgentFiles: () => inAgentFiles,
  });
}

const MEMORY_KEY_CONFIG = {
  agents: { defaults: { memorySearch: { provider: "auto", remote: { apiKey } } } },
};

function promptOf(row: Row | undefined): string {
  return (JSON.parse(row?.action ?? "{}") as { prompt?: string }).prompt ?? "";
}

describe("the re-add notice in the bell", () => {
  it("is one open-chat notice with its key, raised once across restarts", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    const rows = bell();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "pending", dedupeKey: PROVIDER_READD_DEDUPE_KEY });
    const action = JSON.parse(rows[0]?.action ?? "{}") as Record<string, unknown>;
    expect(action).toMatchObject({ kind: "open_chat", label: "Re-add providers", hidden: true });
    expect(promptOf(rows[0])).toContain(`\`${PROVIDER_READD_SKILL}\``);
    expect(promptOf(rows[0])).toContain("- embedding: saved choice voyage, reason not-connected");
    // The record says what was announced, by key.
    const record = JSON.parse(fs.readFileSync(recordFile, "utf8")) as Record<string, unknown>;
    expect(record).toMatchObject({ requestId: rows[0]?.id, announced: ["choice:embedding:voyage:not-connected"] });
  });

  it("is not raised again after a reboot, with the record read from its file each time", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    const record = parseReaddRecord(JSON.parse(fs.readFileSync(recordFile, "utf8")));
    expect(record.raisedAt).toBeTruthy();
    // Opened, dismissed or ignored: nothing raises it again at any later boot.
    await cancelOperatorRequestByDedupeKey({ dedupeKey: PROVIDER_READD_DEDUPE_KEY, reason: "dismissed" });
    for (let boot = 0; boot < 3; boot += 1) {
      await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    }
    expect(bell()).toHaveLength(1);
    expect(pending()).toEqual([]);
  });

  it("is not raised again after a re-add while items stay open, nor for a loss that comes later", async () => {
    const state = { embedding: VOYAGE_LOST };
    const both = (embedding: PurposeAnswer) => ({
      ...deps({ embedding }),
      savedDefaults: () => [
        { purpose: "image-generation" as const, provider: "xai", reason: "needs-api-key" as const },
      ],
    });
    await runProviderReaddCheck({ retiredAtLoad: [] }, both(state.embedding));
    // Voyage is re-added; the image default is still open. The bell copy is cleared by nobody: still the one.
    await runProviderReaddCheck({ retiredAtLoad: [] }, both(VOYAGE_BACK));
    expect(bell()).toHaveLength(1);
    expect(pending()).toHaveLength(1);
    // Voyage goes missing again, a new loss beside the open one: still the one notice.
    await runProviderReaddCheck({ retiredAtLoad: [] }, both(VOYAGE_LOST));
    expect(bell()).toHaveLength(1);
  });

  it("raises it once for a new record: a later upgrade's retired setting", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    await cancelOperatorRequestByDedupeKey({ dedupeKey: PROVIDER_READD_DEDUPE_KEY, reason: "dismissed" });
    // The later upgrade retires a setting no record has named.
    const found = await capture(MEMORY_KEY_CONFIG);
    for (let boot = 0; boot < 3; boot += 1) {
      await runProviderReaddCheck({ retiredAtLoad: boot === 0 ? found : [] }, deps(state));
    }
    expect(bell()).toHaveLength(2);
    expect(pending()).toHaveLength(1);
    expect(promptOf(pending()[0])).toContain("agents.defaults.memorySearch.remote.apiKey");
  });

  it("never names a pick the seed carried into a list, and takes an older build's notice of them out of the bell", async () => {
    // Roll 46's record: the seed handed its four carried picks to the check as retired settings, and it announced them.
    const carried: RetiredSetting[] = [
      { purpose: "judgement", setting: "agents.defaults.judgementModel" },
      { purpose: "web-search", setting: "tools.web.search.provider" },
    ];
    const withCarried = (state: { embedding: PurposeAnswer }) => ({
      ...deps(state),
      carriedPickSettings: () => new Set(carried.map((setting) => setting.setting)),
    });
    await runProviderReaddCheck({ retiredAtLoad: carried }, deps({ embedding: { providers: [] } }));
    expect(pending()).toHaveLength(1);
    // The next boot knows them for picks: nothing is lost, so the notice leaves the bell and the record empties.
    await runProviderReaddCheck({ retiredAtLoad: [] }, withCarried({ embedding: { providers: [] } }));
    expect(pending()).toHaveLength(0);
    expect(JSON.parse(fs.readFileSync(recordFile, "utf8"))).toMatchObject({ announced: [], retired: [] });
    // A real loss beside them is still announced, and the picks are not in its prompt.
    await runProviderReaddCheck({ retiredAtLoad: [] }, withCarried({ embedding: VOYAGE_LOST }));
    const prompt = promptOf(pending()[0]);
    expect(prompt).toContain("- embedding: saved choice voyage, reason not-connected");
    expect(prompt).not.toContain("agents.defaults.judgementModel");
  });

  it("names the retired settings the boot found, and none of their values", async () => {
    const removed = await capture({
      agents: {
        defaults: {
          memorySearch: { provider: "auto", remote: { apiKey, headers: { "X-A": "b" } } },
        },
      },
    });
    expect(removed).toEqual([
      { purpose: "embedding", setting: "agents.defaults.memorySearch.remote.apiKey" },
      { purpose: "embedding", setting: "agents.defaults.memorySearch.remote.headers" },
    ]);
    await runProviderReaddCheck({ retiredAtLoad: removed }, deps({ embedding: { providers: [] } }));
    const prompt = promptOf(pending()[0]);
    expect(prompt).toContain("- embedding: retired setting agents.defaults.memorySearch.remote.apiKey");
    expect(prompt).not.toContain("fixture-memory-key");
    expect(fs.readFileSync(recordFile, "utf8")).not.toContain("fixture-memory-key");
    // The next boot no longer sees it in the config: the notice in the bell stays.
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps({ embedding: { providers: [] } }));
    expect(pending()).toHaveLength(1);
  });

  it("replaces the notice in the bell when something new is found, never keeping two", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    const inAgentFile = await capture({}, [
      { purpose: "embedding", setting: "agents.list[helper].memorySearch.remote.baseUrl" },
    ]);
    await runProviderReaddCheck({ retiredAtLoad: inAgentFile }, deps(state));
    expect(pending()).toHaveLength(1);
    expect(promptOf(pending()[0])).toContain("agents.list[helper].memorySearch.remote.baseUrl");
    expect(promptOf(pending()[0])).toContain("saved choice voyage");
    expect(bell().find((row) => row.status === "cancelled")?.cancelReason).toBe("superseded");
  });

  it("is taken out of the bell once nothing is missing, and not raised again for a later loss", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    state.embedding = VOYAGE_BACK;
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    expect(pending()).toEqual([]);
    expect(bell()[0]?.cancelReason).toBe("resolved");
    // The record keeps what it announced and the marker that it was shown.
    expect(parseReaddRecord(JSON.parse(fs.readFileSync(recordFile, "utf8")))).toMatchObject({
      announced: ["choice:embedding:voyage:not-connected"],
      retired: [],
      raisedAt: expect.any(String),
    });
    state.embedding = VOYAGE_LOST;
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    expect(pending()).toEqual([]);
    expect(bell()).toHaveLength(1);
  });

  it("stays quiet after the operator dismissed it, while the same thing is missing", async () => {
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    await cancelOperatorRequestByDedupeKey({ dedupeKey: PROVIDER_READD_DEDUPE_KEY, reason: "dismissed" });
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    expect(pending()).toEqual([]);
    expect(bell()).toHaveLength(1);
  });

  it("names the default image model only in the one notice, never raising a second for it (mai, roll 32)", async () => {
    // Boot one, as roll 32 left mai: the bell named what models.purposes answers, not the image default.
    const state = { embedding: VOYAGE_LOST };
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps(state));
    expect(promptOf(pending()[0])).not.toContain("image-generation");
    // Boot two, with the image default read: the record was shown once, so the bell keeps the one notice.
    await runProviderReaddCheck(
      { retiredAtLoad: [] },
      {
        ...deps(state),
        savedDefaults: () => [{ purpose: "image-generation", provider: "xai", reason: "needs-api-key" }],
      },
    );
    expect(bell()).toHaveLength(1);
    expect(pending()).toHaveLength(1);
    expect(promptOf(pending()[0])).not.toContain("image-generation");
  });

  it("says nothing of a default image model whose provider serves", async () => {
    await runProviderReaddCheck(
      { retiredAtLoad: [] },
      {
        ...deps({ embedding: VOYAGE_BACK }),
        savedDefaults: () => [{ purpose: "image-generation", provider: "google" }],
      },
    );
    expect(bell()).toEqual([]);
  });

  it("raises nothing and writes nothing on an instance with nothing lost", async () => {
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps({ embedding: VOYAGE_BACK }));
    expect(bell()).toEqual([]);
    expect(fs.existsSync(recordFile)).toBe(false);
  });

  it("raises it again at the next boot when ringing the bell failed, with what only the failed boot saw", async () => {
    const removed = await capture(MEMORY_KEY_CONFIG);
    const failing = {
      ...deps({ embedding: { providers: [] } }),
      notify: async () => Promise.reject(new Error("bell down")),
    };
    await runProviderReaddCheck({ retiredAtLoad: removed }, failing);
    expect(bell()).toEqual([]);
    // Nothing was shown, so the record is not marked shown.
    expect(parseReaddRecord(JSON.parse(fs.readFileSync(recordFile, "utf8"))).raisedAt).toBeUndefined();
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps({ embedding: { providers: [] } }));
    expect(promptOf(pending()[0])).toContain("agents.defaults.memorySearch.remote.apiKey");
  });

  it("announces a setting the migration removed when a restart cut the boot off before the check", async () => {
    // Boot one: the capture records it, the migration removes it from 1p.json, and the process stops.
    await capture(MEMORY_KEY_CONFIG);
    // Boot two: the config no longer carries it.
    expect(await capture({ agents: { defaults: { memorySearch: { provider: "auto" } } } })).toEqual([]);
    await runProviderReaddCheck({ retiredAtLoad: [] }, deps({ embedding: { providers: [] } }));
    expect(promptOf(pending()[0])).toContain("- embedding: retired setting agents.defaults.memorySearch.remote.apiKey");
  });

  it("does not ring again for an agent's file that keeps its retired setting across restarts", async () => {
    const setting: RetiredSetting = { purpose: "embedding", setting: "agents.list[helper].memorySearch.remote.apiKey" };
    for (let restart = 0; restart < 4; restart += 1) {
      const found = await capture({}, [setting]);
      await runProviderReaddCheck({ retiredAtLoad: found }, deps({ embedding: { providers: [] } }));
      if (restart === 1) {
        await cancelOperatorRequestByDedupeKey({ dedupeKey: PROVIDER_READD_DEDUPE_KEY, reason: "dismissed" });
      }
    }
    expect(bell()).toHaveLength(1);
  });
});
