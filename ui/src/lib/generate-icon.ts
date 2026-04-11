const BG = "#0099ff";
const FG = "#fff";

/** Generate an SVG app icon with a single letter on a blue rounded-rect. */
export function generateIconSvg(letter: string): string {
  const ch = (letter || "A").charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="96" fill="${BG}"/>
  <text x="256" y="380"
    font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif"
    font-weight="700" font-size="400" text-anchor="middle"
    fill="${FG}" letter-spacing="-10"
  >${ch}</text>
</svg>`;
}

function svgToDataUrl(svg: string): string {
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

function svgToPngDataUrl(svg: string, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const img = new Image(size, size);
    img.onload = () => {
      ctx.drawImage(img, 0, 0, size, size);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => reject(new Error("SVG load failed"));
    img.src = svgToDataUrl(svg);
  });
}

// ---------------------------------------------------------------------------
// DOM helpers
// ---------------------------------------------------------------------------

function setLinkHref(rel: string, href: string, type?: string): void {
  let el = document.querySelector<HTMLLinkElement>(`link[rel="${rel}"]`);
  if (!el) {
    el = document.createElement("link");
    el.rel = rel;
    document.head.appendChild(el);
  }
  if (type) el.type = type;
  el.href = href;
}

/**
 * Regenerate all app icons (favicon, apple-touch-icon, PWA manifest) to
 * reflect the current site identity.  Called from SiteSettingsContext whenever
 * the site name or description changes.
 *
 * Uses data: URLs throughout instead of blob: URLs so that Safari's
 * "Add to Home Screen" icon grabber can resolve them (it cannot read blob:).
 */
export async function updateAppIcons(
  siteName: string,
  siteDescription: string,
): Promise<void> {
  const letter = (siteName || "A").charAt(0).toUpperCase();
  const svg = generateIconSvg(letter);
  const svgUrl = svgToDataUrl(svg);

  // 1. Favicon (SVG data URL - universal modern-browser support)
  setLinkHref("icon", svgUrl, "image/svg+xml");

  // 2. PNG data URLs for apple-touch-icon + PWA manifest
  try {
    const [png180, png192, png512] = await Promise.all([
      svgToPngDataUrl(svg, 180),
      svgToPngDataUrl(svg, 192),
      svgToPngDataUrl(svg, 512),
    ]);

    setLinkHref("apple-touch-icon", png180);

    // Update iOS PWA title meta
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (meta) meta.content = siteName || "Agency";

    // 3. Dynamic manifest with data-URL icons
    const manifest = {
      name: `${siteName || "Agency"} Agent`,
      short_name: siteName || "Agency",
      description: siteDescription || "AI agent orchestration platform",
      start_url: "/",
      display: "standalone",
      background_color: "#f7f5f2",
      theme_color: "#0099ff",
      icons: [
        { src: svgUrl, sizes: "any", type: "image/svg+xml", purpose: "any" },
        { src: png192, sizes: "192x192", type: "image/png" },
        { src: png512, sizes: "512x512", type: "image/png" },
        { src: png180, sizes: "180x180", type: "image/png" },
      ],
    };

    const blob = new Blob([JSON.stringify(manifest)], {
      type: "application/manifest+json",
    });
    const manifestUrl = URL.createObjectURL(blob);
    setLinkHref("manifest", manifestUrl);
  } catch {
    // PNG generation can fail in non-browser contexts; favicon still works.
  }
}
