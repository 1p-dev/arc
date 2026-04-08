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

function svgToPngBlob(svg: string, size: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const img = new Image(size, size);
    img.onload = () => {
      ctx.drawImage(img, 0, 0, size, size);
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("toBlob failed"));
      }, "image/png");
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

function revokeBlob(url: string | undefined): void {
  if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
}

let _prevManifest: string | undefined;
let _prevApple: string | undefined;

/**
 * Regenerate all app icons (favicon, apple-touch-icon, PWA manifest) to
 * reflect the current site identity.  Called from SiteSettingsContext whenever
 * the site name or description changes.
 */
export async function updateAppIcons(
  siteName: string,
  siteDescription: string,
): Promise<void> {
  const letter = (siteName || "A").charAt(0).toUpperCase();
  const svg = generateIconSvg(letter);
  const svgUrl = svgToDataUrl(svg);

  // 1. Favicon (SVG data URL — universal modern-browser support)
  setLinkHref("icon", svgUrl, "image/svg+xml");

  // 2. PNG icons for apple-touch-icon + PWA manifest
  try {
    const [png180, png192, png512] = await Promise.all([
      svgToPngBlob(svg, 180),
      svgToPngBlob(svg, 192),
      svgToPngBlob(svg, 512),
    ]);

    const appleUrl = URL.createObjectURL(png180);
    revokeBlob(_prevApple);
    _prevApple = appleUrl;
    setLinkHref("apple-touch-icon", appleUrl);

    // Update iOS PWA title meta
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (meta) meta.content = siteName || "Agency";

    // 3. Dynamic manifest with blob-URL icons
    const icon192Url = URL.createObjectURL(png192);
    const icon512Url = URL.createObjectURL(png512);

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
        { src: icon192Url, sizes: "192x192", type: "image/png" },
        { src: icon512Url, sizes: "512x512", type: "image/png" },
        { src: appleUrl, sizes: "180x180", type: "image/png" },
      ],
    };

    const blob = new Blob([JSON.stringify(manifest)], {
      type: "application/manifest+json",
    });
    const manifestUrl = URL.createObjectURL(blob);
    revokeBlob(_prevManifest);
    _prevManifest = manifestUrl;
    setLinkHref("manifest", manifestUrl);
  } catch {
    // PNG generation can fail in non-browser contexts; favicon still works.
  }
}
