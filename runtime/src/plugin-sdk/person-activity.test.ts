// The person activity seam: one listener, registered by an operator extension's own `api`; core alone notes an action.
import { afterEach, describe, expect, it, vi } from "vitest";
import { getLastPersonActivityMs, notePersonActivity } from "../infra/person-activity.js";
import { markOperatorExtensionCaller } from "../plugins/operator-callers.js";
import { buildPluginLoaderAliasMap, OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS } from "../plugins/sdk-alias.js";
import * as seam from "./person-activity.js";
import { registerPersonActivityListener } from "./person-activity.js";

const operatorApi = (id = "player-one-cloud"): object => {
  const api = {};
  markOperatorExtensionCaller(api, id);
  return api;
};

describe("person-activity seam", () => {
  let release: (() => void) | undefined;
  const register = (api: object, listener: (atMs: number) => void) => {
    const result = registerPersonActivityListener(api, listener);
    if (result.ok) {
      release = result.unregister;
    }
    return result;
  };
  afterEach(() => {
    release?.();
    release = undefined;
    vi.useRealTimers();
  });

  it("exports only the registration: no plugin can note an action", () => {
    expect(Object.keys(seam).toSorted()).toEqual(["registerPersonActivityListener"]);
  });

  it("is kept out of ordinary plugins' aliases and given to operator extensions", () => {
    expect(OPERATOR_ONLY_PLUGIN_SDK_SUBPATHS.has("person-activity")).toBe(true);
    expect(buildPluginLoaderAliasMap(import.meta.url)["player-one/plugin-sdk/person-activity"]).toBeUndefined();
    expect(
      buildPluginLoaderAliasMap(import.meta.url, { includeOperatorOnly: true })[
        "player-one/plugin-sdk/person-activity"
      ],
    ).toMatch(/plugin-sdk\/person-activity\.(ts|js)$/);
  });

  it("refuses an ordinary plugin's api, and anything that is not an operator extension's", () => {
    expect(registerPersonActivityListener({}, () => undefined)).toMatchObject({ ok: false, code: "operator_only" });
    expect(registerPersonActivityListener(null as unknown as object, () => undefined)).toMatchObject({
      ok: false,
      code: "operator_only",
    });
  });

  it("tells the operator extension's listener each note, and nothing once it unregisters", () => {
    const heard: number[] = [];
    expect(register(operatorApi(), (at) => heard.push(at))).toMatchObject({ ok: true });
    notePersonActivity(1_000);
    release?.();
    release = undefined;
    notePersonActivity(2_000);
    expect(heard).toEqual([1_000]);
  });

  it("refuses a second listener while one is held, and a listener that is no function", () => {
    expect(register(operatorApi(), () => undefined)).toMatchObject({ ok: true });
    expect(registerPersonActivityListener(operatorApi("other"), () => undefined)).toMatchObject({
      ok: false,
      code: "already_registered",
    });
    expect(registerPersonActivityListener(operatorApi(), "x" as unknown as () => void)).toMatchObject({
      ok: false,
      code: "invalid_params",
    });
  });

  it("takes a time ahead of now as now and keeps the newest time it was told", () => {
    vi.useFakeTimers();
    vi.setSystemTime(50_000);
    const heard: number[] = [];
    register(operatorApi(), (at) => heard.push(at));

    notePersonActivity(90_000);
    notePersonActivity(40_000);
    notePersonActivity();

    expect(heard).toEqual([50_000, 40_000, 50_000]);
    expect(getLastPersonActivityMs()).toBe(50_000);
  });

  it("never throws for a listener that throws or rejects", async () => {
    register(operatorApi(), () => {
      throw new Error("listener down");
    });
    expect(() => notePersonActivity()).not.toThrow();
    release?.();
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    register(operatorApi(), (() => Promise.reject(new Error("send failed"))) as unknown as () => void);
    expect(() => notePersonActivity()).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 10));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});
