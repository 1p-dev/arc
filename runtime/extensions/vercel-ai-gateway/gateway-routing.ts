import type { StreamFn } from "@earendil-works/pi-agent-core";

/** Vercel's provider routing (`providerOptions.gateway`), as pi's `vercelGatewayRouting` compat takes it. */
export type VercelGatewayRouting = { order?: string[]; only?: string[] };

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === "string")
    ? (value as string[])
    : undefined;
}

/**
 * The provider routing a row asks for. An open model's row pins its maker's
 * own endpoint through `params.providerOptions.gateway`
 * (vercel-ai-gateway.jsonc), which reaches the stream hook as extraParams.
 * Only `order` and `only` are read: they are the two fields pi sends.
 */
export function vercelGatewayRoutingFrom(
  extraParams: Record<string, unknown> | undefined,
): VercelGatewayRouting | undefined {
  const providerOptions = extraParams?.providerOptions;
  const gateway =
    providerOptions !== null && typeof providerOptions === "object"
      ? (providerOptions as Record<string, unknown>).gateway
      : undefined;
  if (gateway === null || typeof gateway !== "object") {
    return undefined;
  }
  const order = stringList((gateway as Record<string, unknown>).order);
  const only = stringList((gateway as Record<string, unknown>).only);
  if (!order && !only) {
    return undefined;
  }
  return { ...(order ? { order } : {}), ...(only ? { only } : {}) };
}

/**
 * The stream function with the row's provider routing on the model's
 * `compat.vercelGatewayRouting`, which pi's Chat Completions adapter writes
 * into the request as `providerOptions.gateway`. A row with no routing (every
 * Messages API row) gets the stream function unchanged.
 */
export function wrapVercelGatewayRouting(
  streamFn: StreamFn | undefined,
  extraParams: Record<string, unknown> | undefined,
): StreamFn | undefined {
  const routing = vercelGatewayRoutingFrom(extraParams);
  if (!routing) {
    return streamFn;
  }
  return (model, context, options) =>
    (
      streamFn ??
      ((nextModel) => {
        throw new Error(
          `Vercel AI Gateway routing wrapper requires an underlying streamFn for ${String(nextModel.id)}.`,
        );
      })
    )(
      {
        ...model,
        compat: { ...model.compat, vercelGatewayRouting: routing },
      } as typeof model,
      context,
      options,
    );
}
