import { defaultTheme, type Theme } from "tui"

export const COLORS = {
  accent: "#5b9dff",
  accentSoft: "#8bb8ff",
  green: "#4ade80",
  amber: "#f59e0b",
  red: "#f87171",
  purple: "#a78bfa",
  muted: "#8b949e",
  keyBright: "#cbd5e1",
  raised: "#1a1f29",
  border: "#3b4252",
  highlightBg: "#1e293b",
} as const

export const dshTheme: Theme = {
  ...defaultTheme,
  primary: { fg: COLORS.accent, bold: true },
  highlight: { fg: "#ffffff", bg: COLORS.highlightBg, bold: true },
  border: { fg: COLORS.border },
  muted: { fg: COLORS.muted },
}
