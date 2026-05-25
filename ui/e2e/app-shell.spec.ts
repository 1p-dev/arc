import { expect, test } from "@playwright/test";

// Smoke test that doesn't depend on a live gateway. Verifies the React
// app boots, the brand wordmark renders, and the gateway-connect screen
// is interactive. This is the baseline -- if this breaks, none of the
// composer or chat tests have any chance of passing either.

test("app shell renders without a configured gateway", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));
  page.on("console", (msg) => {
    if (msg.type() === "error") consoleErrors.push(msg.text());
  });

  await page.goto("/");

  // Brand wordmark
  await expect(page.getByText("easy", { exact: false }).first()).toBeVisible({ timeout: 15_000 });

  // The Connect-to-Gateway form -- shown when there's no saved auth.
  await expect(page.getByRole("heading", { name: /Connect to gateway/i })).toBeVisible();
  await expect(page.getByPlaceholder(/wss:\/\//)).toBeVisible();
  await expect(page.getByPlaceholder(/Gateway auth token/i)).toBeVisible();

  // Connect button starts disabled (empty inputs).
  await expect(page.getByRole("button", { name: /Connect/i })).toBeDisabled();

  // Typing in URL + token enables it.
  await page.getByPlaceholder(/wss:\/\//).fill("wss://example.test/ws");
  await page.getByPlaceholder(/Gateway auth token/i).fill("test-token");
  await expect(page.getByRole("button", { name: /Connect/i })).toBeEnabled();

  // No unhandled errors on initial load. We swallow environmental
  // noise that's not an app bug: WebSocket connect failures (no real
  // gateway here) and the service-worker SSL warning from Vite's
  // self-signed dev cert.
  const noise = /WebSocket|ws:\/\/|wss:\/\/|ServiceWorker|SSL certificate/i;
  expect(consoleErrors.filter((e) => !noise.test(e))).toEqual([]);
});
