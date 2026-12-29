import { useEffect, useState } from "react";
import { Bot } from "lucide-react";
import { cn } from "@/lib/utils";

/** Agent avatar: uploaded -> generated fallback -> initial monogram/Bot (never a broken-image icon). */
export function BoardAvatar({
  url,
  fallbackUrl,
  name,
  size = "sm",
  className,
}: {
  url?: string;
  fallbackUrl?: string;
  name: string;
  size?: "xs" | "sm" | "md";
  className?: string;
}) {
  const [phase, setPhase] = useState<"p" | "f" | "m">(() => (url ? "p" : fallbackUrl ? "f" : "m"));
  useEffect(() => setPhase(url ? "p" : fallbackUrl ? "f" : "m"), [url, fallbackUrl]);
  const src = phase === "p" ? url : phase === "f" ? fallbackUrl : undefined;
  if (src) {
    return (
      <img
        src={src}
        alt=""
        className={cn("h-full w-full rounded-[inherit] object-cover", className)}
        onError={() => setPhase(phase === "p" && fallbackUrl && fallbackUrl !== url ? "f" : "m")}
      />
    );
  }
  const initial = name.trim().charAt(0).toUpperCase();
  if (initial) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          "select-none font-semibold leading-none text-muted-foreground",
          size === "xs" ? "text-[9px]" : size === "md" ? "text-[12px]" : "text-[10px]",
          className,
        )}
      >
        {initial}
      </span>
    );
  }
  return <Bot className={cn(size === "xs" ? "h-2.5 w-2.5" : size === "md" ? "h-4 w-4" : "h-3 w-3", "text-muted-foreground", className)} aria-hidden="true" />;
}
