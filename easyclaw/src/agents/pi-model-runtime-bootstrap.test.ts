import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent/core/model-runtime";
import { describe, expect, it, vi } from "vitest";

function createCredentialStore(): CredentialStore & {
  list: ReturnType<typeof vi.fn<() => Promise<readonly CredentialInfo[]>>>;
} {
  return {
    read: vi.fn<(_providerId: string) => Promise<Credential | undefined>>(async () => undefined),
    list: vi.fn<() => Promise<readonly CredentialInfo[]>>(async () => []),
    modify: vi.fn<
      (
        _providerId: string,
        _fn: (current: Credential | undefined) => Promise<Credential | undefined>,
      ) => Promise<Credential | undefined>
    >(async (_providerId, fn) => fn(undefined)),
    delete: vi.fn<(_providerId: string) => Promise<void>>(async () => undefined),
  };
}

function registerTestProvider(runtime: ModelRuntime): void {
  runtime.registerProvider("bootstrap-test", {
    baseUrl: "https://bootstrap.test/v1",
    api: "openai-completions",
    apiKey: "bootstrap-test-key", // secret-scan-ok: synthetic test key
    models: [
      {
        id: "bootstrap-model",
        name: "Bootstrap Model",
        api: "openai-completions",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8_192,
        maxTokens: 1_024, // secret-scan-ok: model row field
      },
    ],
  });
}

describe("ModelRuntime deferred bootstrap patch", () => {
  it("keeps the default create lifecycle ready and unchanged", async () => {
    const credentials = createCredentialStore(); // secret-scan-ok: fake test store

    const runtime = await ModelRuntime.create({ credentials, modelsPath: null });

    expect(() => runtime.getModels()).not.toThrow();
    expect(credentials.list).toHaveBeenCalledTimes(1);
  });

  it("batches registrations behind one shared final bootstrap", async () => {
    const credentials = createCredentialStore(); // secret-scan-ok: fake test store
    const runtime = await ModelRuntime.create({
      credentials,
      modelsPath: null,
      deferInitialRefresh: true,
    });

    expect(() => runtime.getModels()).toThrow(/bootstrap is not finished/i);
    expect(credentials.list).not.toHaveBeenCalled();

    registerTestProvider(runtime);
    expect(credentials.list).not.toHaveBeenCalled();
    expect(runtime.getRegisteredProviderIds()).toContain("bootstrap-test");

    const first = runtime.finishBootstrap({ allowNetwork: false });
    const concurrent = runtime.finishBootstrap({ allowNetwork: false });
    expect(concurrent).toBe(first);
    expect(() => runtime.unregisterProvider("bootstrap-test")).toThrow(/bootstrap is finishing/i);

    await first;

    expect(credentials.list).toHaveBeenCalledTimes(1);
    expect(runtime.getModel("bootstrap-test", "bootstrap-model")).toBeTruthy();
    expect(runtime.finishBootstrap({ allowNetwork: false })).toBe(first);
    expect(credentials.list).toHaveBeenCalledTimes(1);
  });

  it("keeps a failed bootstrap failed and blocks runtime use", async () => {
    const runtime = await ModelRuntime.create({
      credentials: createCredentialStore(), // secret-scan-ok: fake test store
      modelsPath: null,
      deferInitialRefresh: true,
    });
    const cause = new Error("test bootstrap refresh failure");
    Object.defineProperty(runtime, "refreshImpl", {
      value: vi.fn(async () => {
        throw cause;
      }),
    });

    const first = runtime.finishBootstrap({ allowNetwork: false });
    const concurrent = runtime.finishBootstrap({ allowNetwork: false });
    expect(concurrent).toBe(first);
    await expect(first).rejects.toMatchObject({ cause });

    expect(runtime.finishBootstrap({ allowNetwork: false })).toBe(first);
    expect(() => runtime.getModels()).toThrow(/bootstrap failed/i);
    expect(() => registerTestProvider(runtime)).toThrow(/bootstrap failed/i);
  });

  it("retains refresh-on-mutation after bootstrap is ready", async () => {
    const credentials = createCredentialStore(); // secret-scan-ok: fake test store
    const runtime = await ModelRuntime.create({ credentials, modelsPath: null });
    expect(credentials.list).toHaveBeenCalledTimes(1);

    registerTestProvider(runtime);

    await vi.waitFor(() => {
      expect(credentials.list).toHaveBeenCalledTimes(2);
    });
    expect(runtime.getModel("bootstrap-test", "bootstrap-model")).toBeTruthy();
  });
});
