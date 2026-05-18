const BG = "#0099ff";
const FG = "#fff";
const DEFAULT_NAME = "Example Site";
const DEFAULT_DESCRIPTION = "AI agent orchestration platform";
let manifestObjectUrl: string | null = null;

/** Generate an SVG app icon with a single letter on a blue rounded-rect. */
export function generateIconSvg(letter: string): string {
  const ch = (letter || "A").charAt(0).toUpperCase();
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="96" fill="${BG}"/>
  <text x="256" y="380"
    font-family="system-ui,-apple-system,'Helvetica Neue',Arial,sans-serif"
    font-weight="700" font-size="400" text-anchor="middle"
    fill="${FG}" letter-spacing="0"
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

function imageToPngDataUrl(src: string, size: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const img = new Image();
    img.onload = () => {
      ctx.clearRect(0, 0, size, size);
      ctx.drawImage(img, 0, 0, size, size);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => reject(new Error("Image load failed"));
    img.src = src;
  });
}

function generateOgImageDataUrl(
  siteName: string,
  siteDescription: string,
  logoDataUrl?: string,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = 1200;
    canvas.height = 630;
    const ctx = canvas.getContext("2d");
    if (!ctx) return reject(new Error("No 2D context"));

    const draw = (logo?: HTMLImageElement) => {
      ctx.fillStyle = "#f7f5f2";
      ctx.fillRect(0, 0, canvas.width, canvas.height);

      ctx.fillStyle = "#ffffff";
      ctx.strokeStyle = "#dedbd5";
      ctx.lineWidth = 2;
      roundRect(ctx, 96, 96, 1008, 438, 28);
      ctx.fill();
      ctx.stroke();

      if (logo) {
        ctx.save();
        roundRect(ctx, 144, 159, 168, 168, 36);
        ctx.clip();
        ctx.drawImage(logo, 144, 159, 168, 168);
        ctx.restore();
      } else {
        ctx.fillStyle = BG;
        roundRect(ctx, 144, 159, 168, 168, 36);
        ctx.fill();
        ctx.fillStyle = FG;
        ctx.font = "700 118px system-ui, -apple-system, Segoe UI, sans-serif";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText((siteName || DEFAULT_NAME).charAt(0).toUpperCase(), 228, 247);
      }

      ctx.textAlign = "left";
      ctx.textBaseline = "alphabetic";
      ctx.fillStyle = "#111827";
      ctx.font = "700 76px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.fillText(siteName || DEFAULT_NAME, 352, 234, 660);

      ctx.fillStyle = "#4b5563";
      ctx.font = "400 34px system-ui, -apple-system, Segoe UI, sans-serif";
      ctx.fillText(siteDescription || DEFAULT_DESCRIPTION, 352, 304, 680);

      resolve(canvas.toDataURL("image/png"));
    };

    if (!logoDataUrl) {
      draw();
      return;
    }

    const logo = new Image();
    logo.onload = () => draw(logo);
    logo.onerror = () => draw();
    logo.src = logoDataUrl;
  });
}

function roundRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number,
): void {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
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

function setMeta(selector: string, content: string): void {
  const el = document.querySelector<HTMLMetaElement>(selector);
  if (el) el.content = content;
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
  logoDataUrl?: string,
  assetBaseUrl?: string,
  assetVersion = "0",
): Promise<void> {
  const letter = (siteName || "A").charAt(0).toUpperCase();
  const svg = generateIconSvg(letter);
  const svgUrl = svgToDataUrl(svg);
  const iconSource = logoDataUrl || svgUrl;
  const assetUrl = (name: string) =>
    `${assetBaseUrl?.replace(/\/$/, "")}/${name}?v=${encodeURIComponent(assetVersion)}`;

  setLinkHref(
    "icon",
    logoDataUrl && assetBaseUrl ? assetUrl("favicon.png") : iconSource,
    logoDataUrl ? "image/png" : "image/svg+xml",
  );

  try {
    const [png180, png192, png512] = await Promise.all([
      logoDataUrl ? imageToPngDataUrl(logoDataUrl, 180) : svgToPngDataUrl(svg, 180),
      logoDataUrl ? imageToPngDataUrl(logoDataUrl, 192) : svgToPngDataUrl(svg, 192),
      logoDataUrl ? imageToPngDataUrl(logoDataUrl, 512) : svgToPngDataUrl(svg, 512),
    ]);

    setLinkHref("apple-touch-icon", logoDataUrl && assetBaseUrl ? assetUrl("apple-touch-icon.png") : png180);

    // Update iOS PWA title meta
    const meta = document.querySelector<HTMLMetaElement>(
      'meta[name="apple-mobile-web-app-title"]',
    );
    if (meta) meta.content = siteName || "Example Site";

    const ogImage = logoDataUrl && assetBaseUrl
      ? assetUrl("og.svg")
      : await generateOgImageDataUrl(siteName, siteDescription, logoDataUrl);
    setMeta('meta[property="og:image"]', ogImage);
    setMeta('meta[name="twitter:image"]', ogImage);

    const manifest = {
      name: siteName || DEFAULT_NAME,
      short_name: siteName || DEFAULT_NAME,
      description: siteDescription || DEFAULT_DESCRIPTION,
      start_url: "/",
      display: "standalone",
      background_color: "#f7f5f2",
      theme_color: "#0099ff",
      icons: [
        ...(logoDataUrl ? [] : [{ src: svgUrl, sizes: "any", type: "image/svg+xml", purpose: "any" }]),
        { src: logoDataUrl && assetBaseUrl ? assetUrl("icon-192.png") : png192, sizes: "192x192", type: "image/png" },
        { src: logoDataUrl && assetBaseUrl ? assetUrl("icon-512.png") : png512, sizes: "512x512", type: "image/png" },
        { src: logoDataUrl && assetBaseUrl ? assetUrl("apple-touch-icon.png") : png180, sizes: "180x180", type: "image/png" },
      ],
    };

    const blob = new Blob([JSON.stringify(manifest)], {
      type: "application/manifest+json",
    });
    if (manifestObjectUrl) URL.revokeObjectURL(manifestObjectUrl);
    const manifestUrl = URL.createObjectURL(blob);
    manifestObjectUrl = manifestUrl;
    setLinkHref("manifest", manifestUrl);
  } catch {
    // PNG generation can fail in non-browser contexts; favicon still works.
  }
}
