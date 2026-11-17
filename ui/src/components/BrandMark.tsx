import { DEFAULT_SITE_NAME } from "@/lib/default-site-name";
import { cn } from "@/lib/utils";

interface BrandMarkProps {
  name?: string;
  logoDataUrl?: string;
  className?: string;
  textClassName?: string;
  roundedClassName?: string;
}

export function BrandMark({
  name,
  logoDataUrl,
  className,
  textClassName,
  roundedClassName = "rounded-lg",
}: BrandMarkProps) {
  const fallback = (name || DEFAULT_SITE_NAME).charAt(0).toUpperCase();

  return (
    <div
      className={cn(
        "flex items-center justify-center overflow-hidden",
        logoDataUrl ? "bg-background" : "bg-primary",
        roundedClassName,
        className,
      )}
    >
      {logoDataUrl ? (
        <img
          src={logoDataUrl}
          alt=""
          className="h-full w-full object-contain"
          draggable={false}
        />
      ) : (
        <span className={cn("text-primary-foreground font-bold text-sm", textClassName)}>
          {fallback}
        </span>
      )}
    </div>
  );
}
