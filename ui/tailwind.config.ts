import type { Config } from "tailwindcss";

export default {
  darkMode: ["class"],
  content: ["./pages/**/*.{ts,tsx}", "./components/**/*.{ts,tsx}", "./app/**/*.{ts,tsx}", "./src/**/*.{ts,tsx}"],
  prefix: "",
  theme: {
    container: {
      center: true,
      padding: "2rem",
      screens: {
        "2xl": "1400px",
      },
    },
    extend: {
      fontSize: {
        xs: ["0.8125rem", { lineHeight: "1.125rem" }],   // 13px (was 12px)
        sm: ["0.9375rem", { lineHeight: "1.375rem" }],   // 15px (was 14px)
        base: ["1.0625rem", { lineHeight: "1.625rem" }], // 17px (was 16px)
        lg: ["1.1875rem", { lineHeight: "1.875rem" }],   // 19px (was 18px)
        xl: ["1.3125rem", { lineHeight: "1.875rem" }],   // 21px (was 20px)
        "2xl": ["1.5625rem", { lineHeight: "2.125rem" }], // 25px (was 24px)
        "3xl": ["1.9375rem", { lineHeight: "2.375rem" }], // 31px (was 30px)
        "4xl": ["2.3125rem", { lineHeight: "2.625rem" }], // 37px (was 36px)
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'BlinkMacSystemFont', '"Segoe UI"', 'Roboto', '"Helvetica Neue"', 'Arial', 'sans-serif'],
      },
      letterSpacing: {
        /* Figma applies a subtle negative tracking on Inter (~-0.02em across the
         * scale: -0.32px on 16px titles, -0.28px on 14px body, -0.24px on 12px
         * small text). We collapse all three to a single utility class. */
        figma: "-0.02em",
      },
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        warning: {
          DEFAULT: "hsl(var(--warning))",
          foreground: "hsl(var(--warning-foreground))",
        },
        success: {
          DEFAULT: "hsl(var(--success))",
          foreground: "hsl(var(--success-foreground))",
        },
        info: {
          DEFAULT: "hsl(var(--info))",
          foreground: "hsl(var(--info-foreground))",
        },
        sidebar: {
          DEFAULT: "hsl(var(--sidebar-background))",
          foreground: "hsl(var(--sidebar-foreground))",
          primary: "hsl(var(--sidebar-primary))",
          "primary-foreground": "hsl(var(--sidebar-primary-foreground))",
          accent: "hsl(var(--sidebar-accent))",
          "accent-foreground": "hsl(var(--sidebar-accent-foreground))",
          border: "hsl(var(--sidebar-border))",
          ring: "hsl(var(--sidebar-ring))",
        },
        /*
         * Brand indigo (#5354D8) — the vibrant blue-purple the design
         * team uses for sidebar/topbar nav glyphs. Distinct from the
         * darker brand-navy (`--brand-950` / sidebar-primary) used for
         * filled pills and the topbar background. Use `text-brand-icon`
         * on any Lucide/SVG icon to match the Figma color exactly.
         */
        "brand-icon": "hsl(var(--brand-icon))",
      },
      borderRadius: {
        "2xl": "calc(var(--radius) + 6px)",
        xl: "calc(var(--radius) + 2px)",
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      keyframes: {
        "accordion-down": {
          from: {
            height: "0",
          },
          to: {
            height: "var(--radix-accordion-content-height)",
          },
        },
        "accordion-up": {
          from: {
            height: "var(--radix-accordion-content-height)",
          },
          to: {
            height: "0",
          },
        },
        thinking: {
          "0%, 100%": { height: "0.75rem", opacity: "0.4" },
          "50%": { height: "1.25rem", opacity: "1" },
        },
      },
      animation: {
        "accordion-down": "accordion-down 0.2s ease-out",
        "accordion-up": "accordion-up 0.2s ease-out",
        "thinking-1": "thinking 1.2s ease-in-out infinite",
        "thinking-2": "thinking 1.2s ease-in-out 0.2s infinite",
        "thinking-3": "thinking 1.2s ease-in-out 0.4s infinite",
      },
    },
  },
  plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography"), require("tailwind-scrollbar-hide")],
} satisfies Config;
