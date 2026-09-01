import { describe, expect, it, vi } from "vitest";

let writtenConfig: unknown = null;
let writtenOptions: Record<string, unknown> | undefined;

// `importOriginal` spread, not a hand-listed factory: a hand-listed one makes
// `skills.ts` fail at IMPORT the moment it binds another name from this module,
// so the suite goes dark rather than red. It did exactly that when #664 added
// the baseline read here.
vi.mock("../../config/config.js", async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import("../../config/config.js")>()),
    loadConfig: () => ({
      skills: {
        entries: {},
      },
    }),
    readConfigFileSnapshotForWrite: async (options?: { writerLabel?: string }) => ({
      snapshot: null,
      writeOptions: { expectedConfigSource: "test-baseline", ...options },
    }),
    writeConfigFile: async (cfg: unknown, options?: Record<string, unknown>) => {
      writtenConfig = cfg;
      writtenOptions = options;
    },
  };
});

const { skillsHandlers } = await import("./skills.js");

describe("skills.update", () => {
  it("strips embedded CR/LF from apiKey", async () => {
    writtenConfig = null;
    writtenOptions = undefined;

    let ok: boolean | null = null;
    let error: unknown = null;
    await skillsHandlers["skills.update"]({
      params: {
        skillKey: "brave-search",
        apiKey: "abc\r\ndef",
      },
      req: {} as never,
      client: null as never,
      isWebchatConnect: () => false,
      context: {} as never,
      respond: (success, _result, err) => {
        ok = success;
        error = err;
      },
    });

    expect(ok).toBe(true);
    expect(error).toBeUndefined();
    expect(writtenConfig).toMatchObject({
      skills: {
        entries: {
          "brave-search": {
            apiKey: "abcdef",
          },
        },
      },
    });
    // The write is handed the baseline it read, rather than being called bare
    // (#664). Cheap here, and it is the wiring the write-baseline suite proves
    // against real config I/O.
    expect(writtenOptions).toMatchObject({ expectedConfigSource: "test-baseline" });
  });
});
