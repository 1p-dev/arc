/**
 * Brand source — the normalised input the materialise/reconcile layers consume.
 *
 * branding/ never imports site-settings (keeps the dependency one-way and
 * avoids an import cycle). Callers pass a plain settings-shaped object; this
 * decodes the display-logo and square-icon dataURLs into raw bytes and stamps
 * the version. The dataURLs are the current at-rest representation; when we
 * later move the masters to hosted files, only this adapter changes.
 */

export interface BrandSource {
  siteName: string;
  siteDescription: string;
  accentColor?: string;
  /** The header's background colour; the manifest's theme and background colours follow it. */
  topbarColor?: string;
  /** Decoded proportional display-logo bytes, or null when unset. */
  logo: Buffer | null;
  /** Decoded square site-icon source, or null when the generated initial is used. */
  icon: Buffer | null;
  /** Decoded light-on-dark topbar wordmark bytes, or null when unset. Hosted
   *  as a single PNG, independent of the master logo. */
  topbarLogo: Buffer | null;
  /** Cache-busting version stamp (the brand's updatedAt). */
  version: number;
}

/** Minimal shape we need from site settings — structural, not an import. */
export interface BrandSettingsLike {
  siteName: string;
  siteDescription: string;
  accentColor?: string;
  topbarColor?: string;
  siteLogoDataUrl?: string;
  siteIconDataUrl?: string;
  topbarLogoDataUrl?: string;
  updatedAt?: number;
}

export function decodeDataUrl(dataUrl: string | undefined): Buffer | null {
  if (!dataUrl) {
    return null;
  }
  const match = /^data:[^;,]+;base64,(.*)$/i.exec(dataUrl);
  if (!match) {
    return null;
  }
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
    topbarColor: s.topbarColor,
    logo: decodeDataUrl(s.siteLogoDataUrl),
    icon: decodeDataUrl(s.siteIconDataUrl),
    topbarLogo: decodeDataUrl(s.topbarLogoDataUrl),
    version: s.updatedAt ?? 0,
  };
}
