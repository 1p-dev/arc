import type { CDPSession, Page } from "playwright-core";
import { withTimeout } from "../infra/timeout.js";

type PageCdpSend = (method: string, params?: Record<string, unknown>) => Promise<unknown>;

async function withCdpSession<T>(page: Page, ms: number | undefined, fn: (s: CDPSession) => Promise<T>): Promise<T> {
  const pending = page.context().newCDPSession(page);
  const session = ms
    ? await withTimeout(() => pending, { timeoutMs: ms, label: "page CDP session" }).catch((err) => {
        void pending.then((late) => late.detach().catch(() => {})).catch(() => {});
        throw err;
      })
    : await pending;
  try {
    return ms ? await withTimeout(() => fn(session), { timeoutMs: ms, label: "page CDP call" }) : await fn(session);
  } finally {
    await session.detach().catch(() => {});
  }
}

export async function withPageScopedCdpClient<T>(opts: {
  cdpUrl: string;
  page: Page;
  targetId?: string;
  timeoutMs?: number;
  fn: (send: PageCdpSend) => Promise<T>;
}): Promise<T> {
  return await withCdpSession(opts.page, opts.timeoutMs, async (session) => {
    return await opts.fn((method, params) =>
      (session.send as unknown as (method: string, params?: Record<string, unknown>) => Promise<unknown>)(
        method,
        params,
      ),
    );
  });
}
