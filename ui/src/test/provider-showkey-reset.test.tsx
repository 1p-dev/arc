/** @vitest-environment jsdom */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Profiler } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProviderSetupScreen } from "@/components/setup/ProviderSetupScreen";
import { renderAddAccount } from "@/test/helpers/add-account";

const mocks = vi.hoisted(() => ({
  request: vi.fn(),
  connectShouldFail: false,
}));

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => ({ request: mocks.request, httpBaseUrl: "https://gateway.example.test", token: "test-token" }),
  useGatewayStatus: () => ({ status: "connected" }),
}));

vi.mock("@/contexts/ProjectContext", () => ({
  useProject: () => ({
    enabled: true,
    ready: true,
    allProjects: false,
    scope: { kind: "project", projectId: "test-project" },
    scopeProjectId: "test-project",
    requireProjectId: () => "test-project",
    lastProjectId: "test-project",
    selectedProjectId: "test-project",
  }),
}));

vi.mock("@/gateway/vaultApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/gateway/vaultApi")>()),
  createVaultApi: () => ({
    create: async () => ({ item: { ref: { source: "vault", provider: "player-one", id: "captured-item" } } }),
    delete: async () => {},
  }),
}));

beforeEach(() => {
  window.localStorage.clear();
  mocks.connectShouldFail = false;
  mocks.request.mockReset();
  mocks.request.mockImplementation(async (method: string) => {
    if (method === "providers.available") {
      return {
        ok: true,
        payload: {
          providers: [
            { id: "openai", label: "OpenAI", authKinds: ["api_key"] },
            { id: "openrouter", label: "OpenRouter", authKinds: ["api_key"] },
            {
              id: "github-copilot",
              label: "GitHub Copilot",
              authKinds: ["api_key"],
              card: {
                auth: "api_key",
                description: "Copilot through your GitHub account",
                keyPlaceholder: "github_pat_...",
                keyHelp: { url: "https://github.com/settings/personal-access-tokens/new", linkText: "Make a token" },
              },
            },
            { id: "custom", label: "Custom", authKinds: ["api_key"] },
          ],
        },
      };
    }
    if (method === "providers.connect") {
      if (mocks.connectShouldFail) {
        return { ok: false, error: { message: "Key rejected by upstream" } };
      }
      return { ok: true, payload: { ok: true } };
    }
    if (method === "models.flushCaches") {
      return { ok: true, payload: {} };
    }
    if (method === "onboard.status") {
      return { ok: true, payload: { providers: [], accountOrder: {} } };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("ProviderSetupScreen showKey reset", () => {
  it("resets showKey to password after a phase round-trip through saving and error", async () => {
    mocks.connectShouldFail = true;
    render(<ProviderSetupScreen initialProviderId="openai-api" recheck={() => {}} />);

    const keyInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(keyInput.type).toBe("password");

    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(keyInput.type).toBe("text");
    expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument();

    const syntheticKey = ["sk", "test", "phasereset0123456789"].join("-"); // secret-scan-ok: synthetic test key
    fireEvent.change(keyInput, { target: { value: syntheticKey } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));

    const retryBtn = await screen.findByRole("button", { name: "Try again" });
    fireEvent.click(retryBtn);

    const remountedInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(remountedInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("resets showKey to password when initialProviderId changes on the same mounted screen", async () => {
    const { rerender } = render(<ProviderSetupScreen initialProviderId="openai-api" recheck={() => {}} />);

    const firstInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(firstInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(firstInput.type).toBe("text");

    rerender(<ProviderSetupScreen initialProviderId="openrouter" recheck={() => {}} />);
    await waitFor(() => {
      const nextInput = screen.getByLabelText("API key") as HTMLInputElement;
      expect(nextInput.type).toBe("password");
    });
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();

    // Reveal again, then switch to the custom-provider phase.
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect((screen.getByLabelText("API key") as HTMLInputElement).type).toBe("text");

    rerender(<ProviderSetupScreen initialProviderId="custom" recheck={() => {}} />);
    await waitFor(() => {
      expect(screen.getByLabelText("Provider name")).toBeInTheDocument();
    });
    expect((screen.getByLabelText("API key") as HTMLInputElement).type).toBe("password");
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("resets showKey when collapsing and reopening the device sign-in token fallback", async () => {
    render(<ProviderSetupScreen initialProviderId="github-copilot" recheck={() => {}} />);

    const toggle = await screen.findByRole("button", { name: "Use a token instead" });
    fireEvent.click(toggle);

    const tokenInput = (await screen.findByLabelText("GitHub token")) as HTMLInputElement;
    expect(tokenInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(tokenInput.type).toBe("text");

    fireEvent.click(toggle);
    expect(screen.queryByLabelText("GitHub token")).not.toBeInTheDocument();

    fireEvent.click(toggle);
    const reopenedInput = (await screen.findByLabelText("GitHub token")) as HTMLInputElement;
    expect(reopenedInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("starts a second provider card masked in AddAccountDialog after Show was pressed on the first", async () => {
    renderAddAccount();
    await waitFor(() => expect(mocks.request).toHaveBeenCalledWith("providers.available", {}));

    fireEvent.click(await screen.findByRole("button", { name: /OpenAI API/i }));
    const firstInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(firstInput.type).toBe("password");
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(firstInput.type).toBe("text");

    fireEvent.click(document.querySelector("[data-add-account-back]") as HTMLButtonElement);
    fireEvent.click(await screen.findByRole("button", { name: /OpenRouter/i }));

    const secondInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    expect(secondInput.type).toBe("password");
    expect(screen.getByRole("button", { name: "Show" })).toBeInTheDocument();
  });

  it("never commits type=text for even one render frame on provider switch, retry, or token-form reopen", async () => {
    const observedTypes: string[] = [];
    const recordCommit = () => {
      const input = document.querySelector<HTMLInputElement>(
        'input[aria-label="API key"], input[aria-label="GitHub token"]',
      );
      if (input) {
        observedTypes.push(input.type);
      }
    };

    // 1. Provider switch on same mounted screen: Show on OpenAI, then switch to OpenRouter and Custom.
    const { rerender } = render(
      <Profiler id="u1-switch" onRender={recordCommit}>
        <ProviderSetupScreen initialProviderId="openai-api" recheck={() => {}} />
      </Profiler>,
    );
    const firstInput = (await screen.findByLabelText("API key")) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(firstInput.type).toBe("text");

    observedTypes.length = 0;
    rerender(
      <Profiler id="u1-switch" onRender={recordCommit}>
        <ProviderSetupScreen initialProviderId="openrouter" recheck={() => {}} />
      </Profiler>,
    );
    await waitFor(() => expect((screen.getByLabelText("API key") as HTMLInputElement).type).toBe("password"));
    expect(observedTypes.length).toBeGreaterThan(0);
    expect(observedTypes).not.toContain("text");

    // 2. Retry after error phase round-trip: Show, submit failing key, click Try again.
    mocks.connectShouldFail = true;
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect((screen.getByLabelText("API key") as HTMLInputElement).type).toBe("text");
    const syntheticKey = ["sk", "test", "u1framecheck01234567"].join("-"); // secret-scan-ok: synthetic test key
    fireEvent.change(screen.getByLabelText("API key"), { target: { value: syntheticKey } });
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(screen.getByRole("button", { name: "Save provider" }));
    const retryBtn = await screen.findByRole("button", { name: "Try again" });

    observedTypes.length = 0;
    fireEvent.click(retryBtn);
    await screen.findByLabelText("API key");
    expect(observedTypes.length).toBeGreaterThan(0);
    expect(observedTypes).not.toContain("text");

    // 3. Device token fold collapse + reopen on github-copilot.
    rerender(
      <Profiler id="u1-switch" onRender={recordCommit}>
        <ProviderSetupScreen initialProviderId="github-copilot" recheck={() => {}} />
      </Profiler>,
    );
    const toggle = await screen.findByRole("button", { name: "Use a token instead" });
    fireEvent.click(toggle);
    const tokenInput = (await screen.findByLabelText("GitHub token")) as HTMLInputElement;
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    expect(tokenInput.type).toBe("text");
    fireEvent.click(toggle);
    expect(screen.queryByLabelText("GitHub token")).not.toBeInTheDocument();

    observedTypes.length = 0;
    fireEvent.click(toggle);
    await screen.findByLabelText("GitHub token");
    expect(observedTypes.length).toBeGreaterThan(0);
    expect(observedTypes).not.toContain("text");
  });

  it("keeps showKey revealed when Show is clicked immediately after mount before passive effects flush", async () => {
    render(<ProviderSetupScreen initialProviderId="openai-api" recheck={() => {}} />);
    const findPromise = screen.findByLabelText("API key");

    // Simulate a brief event-loop pause right after waitFor's MutationObserver schedules
    // Testing Library's asyncWrapper setTimeout(0) so the timer phase beats React's
    // scheduled passive effects (the phase inversion seen on loaded shard runs).
    const mo = new MutationObserver(() => {
      if (document.querySelector('input[aria-label="API key"]')) {
        mo.disconnect();
        void Promise.resolve()
          .then(() => Promise.resolve())
          .then(() => {
            const end = performance.now() + 3;
            while (performance.now() < end) {
              // hold past the 1 ms timer threshold
            }
          });
      }
    });
    mo.observe(document.body, { childList: true, subtree: true });

    try {
      const keyInput = (await findPromise) as HTMLInputElement;
      expect(keyInput.type).toBe("password");
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      expect(keyInput.type).toBe("text");
      expect(screen.getByRole("button", { name: "Hide" })).toBeInTheDocument();
    } finally {
      mo.disconnect();
    }
  });
});
