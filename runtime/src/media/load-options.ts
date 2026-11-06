export type OutboundMediaLoadParams = {
  maxBytes?: number;
  mediaLocalRoots?: readonly string[];
  optimizeImages?: boolean;
};

export type OutboundMediaLoadOptions = {
  maxBytes?: number;
  localRoots?: readonly string[];
  optimizeImages?: boolean;
};

/**
 * `loadWebMedia` options for an outbound read. No roots given is the default
 * roots, which `loadWebMedia` resolves; an empty list stays empty and allows
 * nothing. It used to be turned into "the defaults" on the way (#92 review).
 */
export function buildOutboundMediaLoadOptions(params: OutboundMediaLoadParams = {}): OutboundMediaLoadOptions {
  return {
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    ...(params.mediaLocalRoots ? { localRoots: params.mediaLocalRoots } : {}),
    ...(params.optimizeImages !== undefined ? { optimizeImages: params.optimizeImages } : {}),
  };
}
