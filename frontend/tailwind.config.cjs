/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        sidebar: "hsl(var(--sidebar))",
        well: {
          DEFAULT: "hsl(var(--well))",
          strong: "hsl(var(--well-strong))",
        },
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
        popover: {
          DEFAULT: "hsl(var(--popover))",
          foreground: "hsl(var(--popover-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        warning: "hsl(var(--warning))",
        success: "hsl(var(--success))",
        heat: {
          past: {
            0: "hsl(var(--heat-past-0))",
            1: "hsl(var(--heat-past-1))",
            2: "hsl(var(--heat-past-2))",
            3: "hsl(var(--heat-past-3))",
            4: "hsl(var(--heat-past-4))",
          },
          focus: {
            0: "hsl(var(--heat-focus-0))",
            1: "hsl(var(--heat-focus-1))",
            2: "hsl(var(--heat-focus-2))",
            3: "hsl(var(--heat-focus-3))",
            4: "hsl(var(--heat-focus-4))",
            ring: "hsl(var(--heat-focus-ring))",
          },
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      fontFamily: {
        sans: [
          '"IBM Plex Sans"',
          '"TokenPulse Sans SC"',
          '"PingFang SC"',
          '"Microsoft YaHei UI"',
          '"Microsoft YaHei"',
          "system-ui",
          "sans-serif",
        ],
        mono: [
          '"IBM Plex Mono"',
          '"TokenPulse Sans SC"',
          '"Cascadia Code"',
          "ui-monospace",
          "SFMono-Regular",
          "Menlo",
          "monospace",
        ],
      },
      boxShadow: {
        panel: "var(--shadow-panel)",
        card: "var(--card-ring)",
      },
    },
  },
  plugins: [],
};
