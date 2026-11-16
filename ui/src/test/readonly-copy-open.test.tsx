/** @vitest-environment jsdom */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * `/read/<token>`: a signed-in person's way in to a copy open only to people
 * signed in here. It asks for the copy's one-time code on the person's own
 * connection and leaves for the copy's signin path; it reads nothing else.
 */

const h = vi.hoisted(() => {
  const request = vi.fn();
  return { request, gateway: { request }, replace: vi.fn() };
});

vi.mock("@/gateway/hooks", () => ({
  useGateway: () => h.gateway,
  useGatewayStatus: () => ({ status: "connected", error: null }),
}));

import ReadonlyCopyOpen from "@/pages/ReadonlyCopyOpen";

const TOKEN = "T".repeat(43); // secret-scan-ok: a made-up token of the right shape

function open(token = TOKEN) {
  render(
    <MemoryRouter initialEntries={[`/read/${token}`]}>
      <Routes>
        <Route path="/read/:token" element={<ReadonlyCopyOpen />} />
      </Routes>
    </MemoryRouter>,
  );
}

const realLocation = window.location;

beforeEach(() => {
  h.request.mockReset();
  h.replace.mockReset();
  Object.defineProperty(window, "location", { configurable: true, writable: true, value: { ...realLocation, replace: h.replace } });
});

afterEach(() => {
  cleanup();
  Object.defineProperty(window, "location", { configurable: true, writable: true, value: realLocation });
});

describe("a signed-in reader's way in", () => {
  it("asks for the copy's one-time code and goes to its signin path, and asks for nothing else", async () => {
    const path = `/__a2a__/read/${TOKEN}/signin?code=${"c".repeat(43)}`;
    h.request.mockResolvedValue({ ok: true, payload: { ok: true, path } });
    open();
    await waitFor(() => expect(h.replace).toHaveBeenCalledWith(path));
    expect(h.request.mock.calls).toEqual([["shares.readonly.signin", { token: TOKEN }]]);
  });

  it("says the copy is not available when the runtime refuses, and goes nowhere", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { ok: false, code: "share_not_found", message: "x" } });
    open();
    expect(await screen.findByText("This share is not available")).toBeInTheDocument();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("never sends the browser anywhere but a copy's own path", async () => {
    h.request.mockResolvedValue({ ok: true, payload: { ok: true, path: "https://evil.example/" } });
    open();
    expect(await screen.findByText("This share is not available")).toBeInTheDocument();
    expect(h.replace).not.toHaveBeenCalled();
  });

  it("asks nothing for a link that is not a copy's", async () => {
    open("not-a-token");
    expect(await screen.findByText("This share is not available")).toBeInTheDocument();
    expect(h.request).not.toHaveBeenCalled();
  });
});
