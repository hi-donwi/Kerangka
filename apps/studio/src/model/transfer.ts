import type { SourceText, StudioBundle } from "../../../../packages/studio-server/src/contracts.js";
import type { ExportedBundle } from "../../../../packages/studio-server/src/export.js";

/**
 * Moving a project in and out of Studio as one file.
 *
 * An export is what is on screen, unsaved changes included, so it is written here and not read
 * from the host, which knows only the files on disk. An import becomes a draft.
 */

type Sources = Record<string, SourceText>;

/** The open sources in the form `POST /api/import` reads. */
export function bundleOf({ entry, sources, revision }: StudioBundle): ExportedBundle {
  return { kind: "kerangka.studio.bundle", version: "0.1", entry, sources, revision };
}

/** A name that Studio does not read as a source when the file is kept inside a project. */
export const bundleName = (entry: string) => `${entry.replace(/(?:\.kerangka)?\.(?:json|yaml|yml)$/, "")}.bundle.json`;

export function downloadBundle(bundle: StudioBundle): void {
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundleOf(bundle))], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = bundleName(bundle.entry);
  link.click();
  // A browser may start reading the file after the click has returned.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export interface Comparison {
  changed: string[];
  added: string[];
  /** Open files that are not in the bundle. Studio deletes nothing, so they stay. */
  kept: number;
}

export function compareSources(open: Sources, imported: Sources): Comparison {
  const paths = Object.keys(imported);
  return {
    changed: paths.filter((path) => open[path] && open[path].text !== imported[path]!.text),
    added: paths.filter((path) => !open[path]),
    kept: Object.keys(open).filter((path) => !imported[path]).length,
  };
}

const files = (count: number) => `${count} file${count === 1 ? "" : "s"}`;

export function importSummary(name: string, { changed, added, kept }: Comparison): string {
  const did = [
    ...(changed.length ? [`${files(changed.length)} changed`] : []),
    ...(added.length ? [`${files(added.length)} added`] : []),
  ].join(", ");
  const rest = kept ? ` ${files(kept)} that ${kept === 1 ? "is not in the bundle stays as it is" : "are not in the bundle stay as they are"}.` : "";
  return `Imported ${name} as an unsaved change: ${did}.${rest}`;
}
