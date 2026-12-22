import { StudioError, sourcePath, type SourceSnapshot, type SourceText } from "./contracts.js";

export interface ExportedBundle {
  kind: "kerangka.studio.bundle";
  version: "0.1";
  entry: string;
  sources: Record<string, SourceText>;
  revision: string;
}

export function exportBundle(snapshot: SourceSnapshot): ExportedBundle {
  const sources: Record<string, SourceText> = Object.create(null) as Record<string, SourceText>;
  for (const [path, source] of Object.entries(snapshot.sources)) {
    if (source.format !== "json" && source.format !== "yaml") throw new StudioError("STUDIO_SAVE_UNSUPPORTED");
    sources[path] = { format: source.format, text: source.text };
  }
  return {
    kind: "kerangka.studio.bundle",
    version: "0.1",
    entry: snapshot.entry,
    sources,
    revision: snapshot.revision,
  };
}

const notABundle = () => new StudioError("STUDIO_DRAFT_REQUEST", "This file is not a bundle that Studio exported.");

export function parseImportedBundle(value: unknown): { entry: string; sources: Record<string, SourceText> } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw notABundle();
  const candidate = value as Record<string, unknown>;
  if (candidate.kind !== "kerangka.studio.bundle" || candidate.version !== "0.1") throw notABundle();
  const entry = candidate.entry;
  // The rule a project is opened under, so a name that can be exported can be imported.
  if (typeof entry !== "string" || !sourcePath(entry)) throw notABundle();
  const sources = candidate.sources;
  if (typeof sources !== "object" || sources === null || Array.isArray(sources)) throw notABundle();
  const parsed: Record<string, SourceText> = Object.create(null) as Record<string, SourceText>;
  for (const [path, raw] of Object.entries(sources as Record<string, unknown>)) {
    if (!sourcePath(path) || typeof raw !== "object" || raw === null || Array.isArray(raw)) throw notABundle();
    const source = raw as Record<string, unknown>;
    if (source.format !== "json" && source.format !== "yaml") throw notABundle();
    if (typeof source.text !== "string") throw notABundle();
    parsed[path] = { format: source.format, text: source.text };
  }
  if (!parsed[entry]) throw notABundle();
  return { entry, sources: parsed };
}
