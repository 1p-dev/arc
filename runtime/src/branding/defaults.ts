/**
 * Generated fallbacks for tenants without a custom logo (and the OG image).
 * Pure string builders — no fs, no sharp — so the HTTP handler always has a
 * valid asset to serve and never 404s a favicon or returns HTML for a
 * manifest. The "always serve something valid" rule lives here.
 */

export function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Square initial-letter icon used when the tenant has no uploaded logo: the
 *  UI's light primary and its foreground (#262523 on #FCFCFA, --primary in
 *  ui/src/index.css), the same as ui/src/lib/generate-icon.ts draws, which
 *  pins the copy. */
export function fallbackIconSvg(siteName: string): string {
  const letter = (siteName || "Easy").charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="96" fill="#262523"/><text x="256" y="380" font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif" font-weight="700" font-size="400" text-anchor="middle" fill="#FCFCFA">${escapeXml(letter)}</text></svg>`;
}

/** Open Graph / share card. Uses the logo URL when present, else the initial. */
export function ogSvg(siteName: string, siteDescription: string, logoHref: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 630"><rect width="1200" height="630" fill="#f7f5f2"/><rect x="96" y="96" width="1008" height="438" rx="28" fill="#fff" stroke="#dedbd5" stroke-width="2"/><image href="${escapeXml(logoHref)}" x="144" y="159" width="168" height="168" preserveAspectRatio="xMidYMid meet"/><text x="352" y="234" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-weight="700" font-size="76" fill="#111827">${escapeXml(siteName)}</text><text x="352" y="304" font-family="system-ui,-apple-system,Segoe UI,sans-serif" font-size="34" fill="#4b5563">${escapeXml(siteDescription)}</text></svg>`;
}
