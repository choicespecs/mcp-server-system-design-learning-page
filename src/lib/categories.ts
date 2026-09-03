export const CATEGORY_META = {
  "data-flow": {
    label: "Protocol & Request Flow",
    color: "var(--color-accent-mint)",
    glow: "var(--glow-mint)",
  },
  scaling: {
    label: "Scaling & Reliability",
    color: "var(--color-accent-amber)",
    glow: "var(--glow-amber)",
  },
  auxiliary: {
    label: "Auth, Safety & Operability",
    color: "var(--color-accent-pink)",
    glow: "var(--glow-pink)",
  },
} as const;

export type Category = keyof typeof CATEGORY_META;
