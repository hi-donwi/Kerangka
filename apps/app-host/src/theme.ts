import { defaultLightTheme, type Theme } from "uidl-runtime";

const system = "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";

/** Studio's palette on the runtime's light theme, so the app, Studio and the playground match. */
export const kerangkaTheme: Theme = {
  ...defaultLightTheme,
  id: "kerangka-app",
  name: "Kerangka",
  primitives: {
    ...defaultLightTheme.primitives,
    color: {
      ...defaultLightTheme.primitives.color,
      primary: "#0b6e64",
      secondary: "#2456c7",
      tertiary: "#a34a00",
      error: "#b42318",
      success: "#0b6e64",
      warning: "#a34a00",
      background: "#f4f1ea",
      "surface-container-low": "#fbfaf7",
      "surface-container": "#f7f4ee",
      "surface-container-high": "#efe9df",
      surface: "#ffffff",
      "surface-elevated": "#ffffff",
      border: "#d8d1c4",
      "border-hover": "#bdb5a5",
      "text-primary": "#1c1b19",
      "text-secondary": "#3f3b35",
      "text-muted": "#5f5a51",
      "text-inverse": "#ffffff",
      accent: "#0b6e64",
      "accent-hover": "#08564e",
      "accent-subtle": "#d5ebe6",
    },
    font: { ...defaultLightTheme.primitives.font, sans: system, mono: "ui-monospace, SFMono-Regular, Menlo, monospace" },
  },
};
