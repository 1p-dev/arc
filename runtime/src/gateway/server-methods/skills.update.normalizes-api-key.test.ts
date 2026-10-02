import { describe, expect, it, vi } from "vitest";

let writtenConfig: unknown = null;
let writtenLabel: string | undefined;

// `skills.update` is a mutation of the fresh config (`mutateConfigFile`). Here
// the fresh config is a fixture and the mutated one is captured, so this case is
// about the normalisation; the transaction under it is `mutate.test.ts`'s.
vi.mock("../../config/mutate.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../config/mutate.js")>();
  return {
    ...actual,
    mutateConfigFile: async (
      mutator: (config: Record<string, unknown>) => unknown,
      opts?: { label?: string },
    ): Promise<unknown> => {
      const fresh: Record<string, unknown> = { skills: { entries: {} } };
      const result = await mutator(fresh);
      if (result !== actual.SKIP_WRITE) {
        writtenConfig = fresh;
        writtenLabel = opts?.label;
      }
      return result;
    },
  };
});

const { skillsHandlers } = await import("./skills.js");

describe("skills.update", () => {
  it("strips embedded CR/LF from apiKey", async () => {
    writtenConfig = null;
    writtenLabel = undefined;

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
    // The write names itself, so the `Config overwrite:` line says who made it (#664).
    expect(writtenLabel).toBe("gateway/skills.update");
  });
});
