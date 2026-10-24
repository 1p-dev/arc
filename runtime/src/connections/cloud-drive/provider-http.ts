import { withTimeout } from "../../infra/timeout.js";
import type { ProviderCall } from "../byo-oauth/types.js";
import { fetchBoundedText } from "../oauth-utils.js";
import type { DriveProbe } from "./types.js";

/**
 * One bearer-authenticated call to a drive provider's API, bounded in time and
 * size. A network failure answers `status: 0` rather than throwing, so a probe
 * can tell "unreachable" from "refused".
 */
export async function providerCall(
  input: ProviderCall & {
    url: string;
    method?: "GET" | "POST";
    form?: URLSearchParams;
    authorize?: boolean;
  },
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const { response, text } = await withTimeout(
      (signal) =>
        fetchBoundedText(
          input.fetch,
          input.url,
          {
            method: input.method ?? "GET",
            headers: {
              Accept: "application/json",
              ...(input.authorize === false ? {} : { Authorization: `Bearer ${input.accessToken}` }), // secret-scan-ok: short-lived request header
              ...(input.form ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
            },
            ...(input.form ? { body: input.form.toString() } : {}),
            redirect: "error",
          },
          signal,
        ),
      { timeoutMs: input.timeoutMs, label: "cloud drive request" },
    );
    let body: unknown;
    try {
      body = text ? (JSON.parse(text) as unknown) : {};
    } catch {
      body = {};
    }
    return {
      status: response.status,
      body: body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {},
    };
  } catch {
    return { status: 0, body: {} };
  }
}

/** The common mapping from a refused probe to a readiness status. */
export function refusedProbe(status: number): DriveProbe {
  if (status === 401) {
    return { status: "reconnect_required" };
  }
  if (status === 403) {
    return { status: "missing_scope" };
  }
  return { status: "temporarily_unavailable" };
}
