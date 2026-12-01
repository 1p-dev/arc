// onboard.auth.remove of a provider's last account disconnects it, so it checks what still names the provider first
// (T-763d03a052cd): with anything left it removes nothing and answers the list; one of several accounts, or an
// acknowledged list, is removed as before.

import { beforeEach, describe, expect, it, vi } from "vitest";

const remove = vi.hoisted(() => ({ handleOnboardAuthRemove: vi.fn(async () => ({ ok: true as const })) }));
const refs = vi.hoisted(() => ({
  lastAccountProvider: vi.fn((_profileId: string): string | undefined => undefined),
  disconnectGate: vi.fn(async (_from: string, _ack: unknown): Promise<unknown> => ({ go: true })),
}));

vi.mock("../../agents/auth-profiles/auth-remove.js", () => remove);
vi.mock("./disconnect-references.js", () => refs);

const { onboardHandlers } = await import("./onboard.js");

async function removeAccount(params: Record<string, unknown>) {
  const respond = vi.fn();
  await onboardHandlers["onboard.auth.remove"]({
    params,
    respond: respond as never,
    context: { logGateway: { info: vi.fn(), warn: vi.fn() }, broadcast: vi.fn() } as never,
    client: null,
    req: { type: "req", id: "1", method: "onboard.auth.remove" },
    isWebchatConnect: () => false,
  });
  return respond.mock.calls[0] as [boolean, unknown?, unknown?];
}

beforeEach(() => {
  remove.handleOnboardAuthRemove.mockClear();
  refs.lastAccountProvider.mockReset().mockReturnValue(undefined);
  refs.disconnectGate.mockReset().mockResolvedValue({ go: true });
});

describe("onboard.auth.remove and the disconnect check", () => {
  it("removes one of several accounts with no check", async () => {
    const [ok] = await removeAccount({ profileId: "anthropic:a" });
    expect(ok).toBe(true);
    expect(refs.disconnectGate).not.toHaveBeenCalled();
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });

  it("removes nothing from a provider's last account while things still name it, and answers the list", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const payload = { error: "references_left", message: "2 chats still name cliproxy.", check: { fingerprint: "fp" } };
    refs.disconnectGate.mockResolvedValueOnce({ go: false, payload });
    const [ok, body] = await removeAccount({ profileId: "cliproxy:default" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", undefined);
    expect(ok).toBe(false);
    expect(body).toEqual(payload);
    expect(remove.handleOnboardAuthRemove).not.toHaveBeenCalled();
  });

  it("removes it once the list is acknowledged", async () => {
    refs.lastAccountProvider.mockReturnValue("cliproxy");
    const [ok] = await removeAccount({ profileId: "cliproxy:default", acknowledgeReferences: "fp" });
    expect(refs.disconnectGate).toHaveBeenCalledWith("cliproxy", "fp");
    expect(ok).toBe(true);
    expect(remove.handleOnboardAuthRemove).toHaveBeenCalledTimes(1);
  });
});
