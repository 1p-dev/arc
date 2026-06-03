/**
 * Brand source — the normalised input the materialise/reconcile layers consume.
 *
 * branding/ never imports site-settings (keeps the dependency one-way and
 * avoids an import cycle). Callers pass a plain settings-shaped object; this
 * decodes the logo dataURL into raw bytes and stamps the version. The dataURL
 * is the current at-rest representation of the logo; when we later move the
 * master to a hosted file, only this adapter changes.
 */

export interface BrandSource {
  siteName: string;
  siteDescription: string;
  accentColor?: string;
  /** Decoded logo bytes, or null when the tenant uses the default. */
  logo: Buffer | null;
  /** Cache-busting version stamp (the brand's updatedAt). */
  version: number;
}

/** Minimal shape we need from site settings — structural, not an import. */
export interface BrandSettingsLike {
  siteName: string;
  siteDescription: string;
  accentColor?: string;
  siteLogoDataUrl?: string;
  updatedAt?: number;
}

export function decodeDataUrl(dataUrl: string | undefined): Buffer | null {
  if (!dataUrl) return null;
  const match = /^data:[^;,]+;base64,(.*)$/i.exec(dataUrl);
  if (!match) return null;
  try {
    const buf = Buffer.from(match[1] || "", "base64");
    return buf.length > 0 ? buf : null;
  } catch {
    return null;
  }
}

export function brandSourceFromSettings(s: BrandSettingsLike): BrandSource {
  return {
    siteName: s.siteName,
    siteDescription: s.siteDescription,
    accentColor: s.accentColor,
    logo: decodeDataUrl(s.siteLogoDataUrl),
    version: s.updatedAt ?? 0,
  };
}
