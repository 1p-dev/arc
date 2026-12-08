/**
 * Player One Trial's accounts come only from the plan check (T-1207, two Player One extensions; #1032 review P3):
 * `providers.connect` and `providers.set` refuse to make one or to turn another row into one, by id or by type, while
 * the row the plan check made still takes the operator's edits behind the usual checks. Gateway tests mount no
 * bundled extensions, so the manifest's answer is stood in for here (its real read is `plugins/managed-accounts.test.ts`).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getProvider, setProvidersDbPathForTests, upsertProvider } from "../../agents/providers/store.js";
import { ErrorCodes } from "../protocol/index.js";
import { providersHandlers } from "./providers.js";

vi.mock("../../plugins/providers.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/providers.js")>()),
  isManagedAccountsProvider: ({ provider }: { provider: string | undefined | null }) =>
    provider?.trim().toLowerCase() === "player-one-trial",
}));

vi.mock("../../agents/model-provider-cache.js", () => ({
  flushModelProviderCaches: () => ({ cleared: [], failed: [] }),
}));

type RespondCall = [boolean, unknown?, { code: number; message: string }?];

async function call(method: string, params: Record<string, unknown>): Promise<RespondCall> {
  const respond = vi.fn();
  await providersHandlers[method]({
    params,
    respond: respond as never,
    context: {} as never,
    client: null,
    req: { type: "req", id: "req-1", method },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as RespondCall;
}

const MANAGED = /managed for you: its accounts come only from its own service/;

describe("Player One Trial's rows and accounts, by hand", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "providers-managed-"));
    setProvidersDbPathForTests(path.join(root, "providers.db"));
  });

  afterEach(() => {
    setProvidersDbPathForTests(null);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("refuses a connect naming it, by id or by type, in any case", async () => {
    for (const provider of [
      { id: "player-one-trial", type: "player-one-trial" },
      { id: " Player-One-Trial ", type: "player-one-trial" },
      { id: "my-endpoint", type: "player-one-trial", baseUrl: "https://providers.1p.dev" },
    ]) {
      // The Vault-reference form the key form sends: the managed refusal answers before the reference is even read.
      const [ok, , error] = await call("providers.connect", {
        provider,
        credentialRef: { source: "vault", provider: "player-one", id: "item-x" },
        projectId: "project-a",
      });
      expect(ok).toBe(false);
      expect(error?.code).toBe(ErrorCodes.INVALID_REQUEST);
      expect(error?.message).toMatch(MANAGED);
    }
    expect(getProvider("player-one-trial")).toBeUndefined();
  });

  it("refuses providers.set creating its row, or turning another row into one", async () => {
    const [created, , createError] = await call("providers.set", {
      provider: { id: "player-one-trial", type: "player-one-trial" },
    });
    expect(created).toBe(false);
    expect(createError?.message).toMatch(MANAGED);
    expect(getProvider("player-one-trial")).toBeUndefined();

    upsertProvider(
      { id: "custom-x", type: "openai", baseUrl: "https://example.test/v1", enabled: true, discovery: false },
      "operator",
    );
    const [flipped, , flipError] = await call("providers.set", {
      provider: { id: "custom-x", type: "player-one-trial", baseUrl: "https://example.test/v1" },
    });
    expect(flipped).toBe(false);
    expect(flipError?.message).toMatch(MANAGED);
    expect(getProvider("custom-x")?.type).toBe("openai");
  });

  it("keeps the row the plan check made open to the operator's edits, but never to another type", async () => {
    upsertProvider(
      {
        id: "player-one-trial",
        type: "player-one-trial",
        baseUrl: "https://providers.1p.dev",
        api: "openai-completions",
        enabled: true,
        discovery: false,
      },
      "plan-check",
    );
    const [toggled] = await call("providers.set", {
      provider: { id: "player-one-trial", type: "player-one-trial", enabled: false },
    });
    expect(toggled).toBe(true);
    expect(getProvider("player-one-trial")?.enabled).toBe(false);

    const [retyped, , retypeError] = await call("providers.set", {
      provider: { id: "player-one-trial", type: "openai" },
    });
    expect(retyped).toBe(false);
    expect(retypeError?.message).toMatch(MANAGED);
    expect(getProvider("player-one-trial")?.type).toBe("player-one-trial");
  });

  it("leaves Player One Provider's own key form open", async () => {
    const [, , error] = await call("providers.connect", {
      provider: { id: "player-one-provider", type: "player-one-provider" },
      credentialRef: { source: "vault", provider: "player-one", id: "item-x" },
      projectId: "project-a",
    });
    expect(error?.message ?? "").not.toMatch(MANAGED);
  });
});
