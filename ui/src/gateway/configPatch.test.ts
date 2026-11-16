import { describe, expect, it, vi } from "vitest";
import { mergeConfigPatches, patchConfig } from "./configPatch";

describe("one write of a config patch", () => {
  it("patches against the config's current hash, acknowledging for the operator", async () => {
    const request = vi.fn(async (method: string) =>
      method === "config.get" ? { ok: true, payload: { hash: "h1" } } : { ok: true, payload: {} },
    );
    await patchConfig({ request } as never, { channels: { telegram: { enabled: true } } });
    expect(request).toHaveBeenLastCalledWith("config.patch", {
      raw: JSON.stringify({ channels: { telegram: { enabled: true } } }),
      acknowledged_skills_loaded: true,
      baseHash: "h1",
    });
  });

  it("gives the runtime's own words for a refusal, on the error or in the payload", async () => {
    const refusing = (answer: unknown) =>
      ({
        request: vi.fn(async (method: string) => (method === "config.get" ? { ok: true, payload: {} } : answer)),
      }) as never;
    await expect(patchConfig(refusing({ ok: false, error: { message: "config changed since you read it" } }), {})).rejects.toThrow(
      "config changed since you read it",
    );
    await expect(patchConfig(refusing({ ok: false, payload: { message: "channels.telegram is invalid" } }), {})).rejects.toThrow(
      "channels.telegram is invalid",
    );
    await expect(patchConfig(refusing({ ok: false }), {})).rejects.toThrow("The change was not saved");
  });
});

describe("two config patches as one write", () => {
  it("merges objects key by key, the later patch winning where both set a value", () => {
    expect(
      mergeConfigPatches(
        { channels: { telegram: { enabled: true, dmPolicy: "open" } }, plugins: { enabled: true } },
        { channels: { telegram: { dmPolicy: "pairing", botToken: { id: "item-9" } }, slack: { enabled: true } } },
      ),
    ).toEqual({
      channels: {
        telegram: { enabled: true, dmPolicy: "pairing", botToken: { id: "item-9" } },
        slack: { enabled: true },
      },
      plugins: { enabled: true },
    });
  });

  it("keeps a null, which deletes, and replaces a list whole", () => {
    expect(mergeConfigPatches({ a: { b: 1, list: [1, 2] } }, { a: { b: null, list: [3] } })).toEqual({
      a: { b: null, list: [3] },
    });
  });

  it("leaves both patches as they were", () => {
    const first = { channels: { telegram: { enabled: true } } };
    const later = { channels: { telegram: { botToken: "ref" } } };
    mergeConfigPatches(first, later);
    expect(first).toEqual({ channels: { telegram: { enabled: true } } });
    expect(later).toEqual({ channels: { telegram: { botToken: "ref" } } });
  });
});
