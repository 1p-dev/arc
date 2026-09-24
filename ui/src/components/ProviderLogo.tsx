import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

const PROVIDER_LOGOS: Record<string, { src: string; backgroundClassName?: string }> = {
  anthropic: { src: "/claude-logo.png" },
  "anthropic-api": { src: "/claude-logo.png" },
  "claude-code": { src: "/claude-logo.png" },
  codex: { src: "/chatgpt-logo.png" },
  openai: { src: "/chatgpt-logo.png" },
  "openai-api": { src: "/chatgpt-logo.png" },
  "openai-codex": { src: "/chatgpt-logo.png" },
  gemini: { src: "/google-logo.png" },
  google: { src: "/google-logo.png" },
  "google-api": { src: "/google-logo.png" },
  "google-vertex": { src: "/google-logo.png" },
  ollama: { src: "/ollama-logo.png" },
  "cloud-ollama": { src: "/ollama-logo.png" },
  xai: { src: "/grok-logo.png", backgroundClassName: "bg-neutral-950" },
  "xai-api": { src: "/grok-logo.png", backgroundClassName: "bg-neutral-950" },
  zai: { src: "/zai-logo.svg" },
  "z-ai": { src: "/zai-logo.svg" },
  fal: { src: "/fal-logo.svg" },
  kimi: { src: "/kimi-logo.svg" },
  "kimi-code": { src: "/kimi-logo.svg" },
  "kimi-coding": { src: "/kimi-logo.svg" },
  moonshot: { src: "/kimi-logo.svg" },
};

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
  const logo: { src: string; backgroundClassName?: string } | undefined = src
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
