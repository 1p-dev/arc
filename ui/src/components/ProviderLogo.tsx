import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { PROVIDER_LOGOS, type ProviderLogoAsset } from "@/lib/providerLogos";

function providerInitials(name: string): string {
  return name.trim().slice(0, 2).toUpperCase() || "?";
}

export function ProviderLogo({
  providerId,
  src,
  name,
  className,
  fallback,
  fallbackClassName,
}: {
  providerId?: string;
  /** A logo file to show instead of the brand map's, e.g. a generic connect
   *  card's file under /provider-logos/. */
  src?: string;
  name: string;
  className?: string;
  fallback?: ReactNode;
  fallbackClassName?: string;
}) {
  const logo: ProviderLogoAsset | undefined = src
    ? { src }
    : providerId
      ? PROVIDER_LOGOS[providerId]
      : undefined;

  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex shrink-0 items-center justify-center overflow-hidden rounded-lg text-xs font-bold",
        logo ? cn(logo.backgroundClassName ?? "bg-white", "ring-1 ring-border/70") : (fallbackClassName ?? "bg-muted text-muted-foreground"),
        className,
      )}
    >
      {logo ? (
        <img src={logo.src} alt="" className="h-full w-full object-contain" />
      ) : (
        fallback ?? providerInitials(name)
      )}
    </span>
  );
}
