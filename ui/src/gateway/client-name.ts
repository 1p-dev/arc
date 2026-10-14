type BrowserNavigator = Pick<Navigator, "platform" | "userAgent"> & {
  userAgentData?: {
    platform?: string;
    brands?: { brand: string }[];
  };
};

/** Human-readable browser name reported to the runtime's Devices page. */
export function describeClientName(nav: BrowserNavigator = navigator): string {
  try {
    const userAgentData = nav.userAgentData;
    const platform = userAgentData?.platform || nav.platform || "Web";
    let browser = "Browser";
    const brands = userAgentData?.brands;

    if (brands && brands.length > 0) {
      const named = brands.filter((brand) => brand.brand && !/not.?a.?brand/i.test(brand.brand));
      const real = named.find((brand) => !/chromium/i.test(brand.brand)) ?? named[0];
      if (real?.brand) browser = real.brand;
    } else {
      const userAgent = nav.userAgent || "";
      if (/Firefox\//.test(userAgent)) browser = "Firefox";
      else if (/Edg\//.test(userAgent)) browser = "Edge";
      else if (/OPR\//.test(userAgent)) browser = "Opera";
      else if (/HeadlessChrome\//.test(userAgent)) browser = "HeadlessChrome";
      else if (/Chrome\//.test(userAgent)) browser = "Chrome";
      else if (/Safari\//.test(userAgent)) browser = "Safari";
    }

    if (/headless.?chrome/i.test(browser)) {
      return `Player One Headless Chrome (on ${platform})`;
    }
    return `${browser} on ${platform}`;
  } catch {
    return "Browser";
  }
}
