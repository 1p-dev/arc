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
  const fallback = (name || "Example Site").charAt(0).toUpperCase();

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
          className="h-full w-full object-cover"
          draggable={false}
        />
      ) : (
        <span className={cn("text-white font-bold text-sm", textClassName)}>
          {fallback}
        </span>
      )}
    </div>
  );
}
