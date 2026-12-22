import { defaultLightTheme, defaultDarkTheme, meridianLightTheme, meridianDarkTheme } from "uidl-runtime";

/**
 * The themes a document may name.
 *
 * Kept apart from `editor-catalog.ts`: that module reads the runtime's component registry,
 * which holds every component, and the console needs only these four objects.
 */
export const editorThemes = [defaultLightTheme, defaultDarkTheme, meridianLightTheme, meridianDarkTheme];
