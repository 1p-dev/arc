import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiKeyExposureWarningDialog } from "@/components/chat/ApiKeyExposureWarning";
import { useApiKeyExposureWarning } from "@/hooks/useApiKeyExposureWarning";
import {
  API_KEY_WARNING_DISABLED_STORAGE_KEY,
  detectPotentialApiKey,
} from "@/lib/api-key-exposure";

function prefixedKey(): string {
  return ["s", "k", "-", "p", "r", "o", "j", "-", "A1b2C3d4".repeat(4)].join("");
}

function opaqueKey(): string {
  return ["Ab3_", "xY7-", "mN9.", "qR2_"].join("").repeat(3);
}

function WarningHarness({ text, onSend }: { text: string; onSend: () => void }) {
  const warning = useApiKeyExposureWarning();

  return (
    <>
      <button type="button" onClick={() => warning.requestSend(text, onSend)}>
        Submit message
      </button>
      <ApiKeyExposureWarningDialog warning={warning} />
    </>
  );
}

function renderWarning(text: string, onSend: () => void) {
  return render(
    <MemoryRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
      <WarningHarness text={text} onSend={onSend} />
    </MemoryRouter>,
  );
}

describe("API key exposure detection", () => {
  it("recognises common prefixed, labelled, private-key, and opaque shapes", () => {
    const label = ["api", "key"].join("_");
    const labelledValue = "r4nd0mvalue".repeat(4);
    const privateKeyHeader = ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ");

    expect(detectPotentialApiKey(prefixedKey())).toBe("known-prefix");
    expect(detectPotentialApiKey(`${label} = ${labelledValue}`)).toBe("labelled-token");
    expect(detectPotentialApiKey(privateKeyHeader)).toBe("private-key");
    expect(detectPotentialApiKey(opaqueKey())).toBe("opaque-token");
  });

  it("does not warn for ordinary prose, UUIDs, hashes, or URLs", () => {
    expect(detectPotentialApiKey("Please check the provider settings and tell me what changed.")).toBeNull();
    expect(detectPotentialApiKey("Item 123e4567-e89b-12d3-a456-426614174000")).toBeNull();
    expect(detectPotentialApiKey(`Commit ${"a1".repeat(32)}`)).toBeNull();
    expect(detectPotentialApiKey("See https://example.test/docs/reference/version-2026-07-18")).toBeNull();
  });

  it("does not warn for a session key, and still warns for key shapes around one", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    expect(detectPotentialApiKey(`agent:arc-coder:chat:${uuid}`)).toBeNull();
    expect(detectPotentialApiKey(`Move agent:ops-manager:subagent:a2a-${uuid} next`)).toBeNull();
    expect(detectPotentialApiKey(`agent:main:cron:job-1:run:${uuid}`)).toBeNull();
    expect(detectPotentialApiKey(`agent:arc-coder:chat:${uuid} and ${prefixedKey()}`)).toBe("known-prefix");
    expect(detectPotentialApiKey(`agent:main:telegram:acct-1:direct:peer-9:thread:${uuid}`)).toBeNull();
    expect(detectPotentialApiKey(opaqueKey())).toBe("opaque-token");
  });

  it("still warns for a secret glued after a session-key prefix", () => {
    expect(detectPotentialApiKey(`agent:main:main:${opaqueKey()}`)).toBe("opaque-token");
    expect(detectPotentialApiKey("agent:main:Ab3dE5gH7jK9mN2pQ4sT6vX8zC1fG3hJ5kL7")).toBe("opaque-token");
    expect(detectPotentialApiKey("agent:main:chat:gsk_A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6")).toBe("opaque-token");
  });

  it("keeps oversized message scans bounded while checking both ends", () => {
    const ordinaryPadding = "ordinary chat text\n".repeat(10_000);

    expect(detectPotentialApiKey(ordinaryPadding)).toBeNull();
    expect(detectPotentialApiKey(`${ordinaryPadding}${prefixedKey()}`)).toBe("known-prefix");
  });
});

describe("API key exposure warning", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("sends ordinary chat text without opening the warning", () => {
    const onSend = vi.fn();
    renderWarning("Please compare the two provider configurations.", onSend);

    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("keeps the message unsent while the operator reviews it", () => {
    const onSend = vi.fn();
    renderWarning(prefixedKey(), onSend);

    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));

    expect(onSend).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Possible API key in this message" })).toBeInTheDocument();
    expect(screen.getByText("Ask your agent for the key.")).toBeInTheDocument();
    expect(screen.getByText("Add it directly to Vault.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Vault" })).toHaveAttribute("href", "/admin/vault");
    expect(document.body).not.toHaveTextContent(prefixedKey());

    fireEvent.click(screen.getByRole("button", { name: "Review message" }));

    expect(onSend).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("offers a muted but enabled send-anyway action", () => {
    const onSend = vi.fn();
    renderWarning(prefixedKey(), onSend);

    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));
    const sendAnyway = screen.getByRole("button", { name: "Send anyway" });

    expect(sendAnyway).toBeEnabled();
    expect(sendAnyway).toHaveClass("bg-muted");
    fireEvent.click(sendAnyway);

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("persists the warning opt-out and bypasses later checks", () => {
    const onSend = vi.fn();
    renderWarning(prefixedKey(), onSend);

    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "I understand the risk. Don't warn me again." }));

    expect(window.localStorage.getItem(API_KEY_WARNING_DISABLED_STORAGE_KEY)).toBe("1");

    fireEvent.click(screen.getByRole("button", { name: "Review message" }));
    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it("bypasses detection immediately when the stored opt-out appears", () => {
    const onSend = vi.fn();
    renderWarning(prefixedKey(), onSend);
    window.localStorage.setItem(API_KEY_WARNING_DISABLED_STORAGE_KEY, "1");

    fireEvent.click(screen.getByRole("button", { name: "Submit message" }));

    expect(onSend).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});
