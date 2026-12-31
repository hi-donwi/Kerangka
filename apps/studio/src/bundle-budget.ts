/**
 * What the console may fetch, and when.
 *
 * The preview needs the UIDL renderer and a schema library; the console needs neither to open a
 * project. One import in the wrong file is enough to bring them back into the first load, and
 * nothing looks different when it happens. So the build measures what each step fetches and
 * fails when a step outgrows its budget or holds a module that belongs to a later one.
 *
 * Sizes are the bytes the host sends: it serves these files uncompressed.
 */

/** The fields of a built chunk this check reads. */
export interface BuiltChunk {
  fileName: string;
  code: string;
  /** Files fetched together with this one. */
  imports: string[];
  /** Files this one fetches later, on demand. */
  dynamicImports: string[];
  moduleIds: string[];
  /** The module the chunk was made for: an HTML entry, or a dynamically imported file. */
  facadeModuleId?: string | null;
}

export interface Step {
  name: string;
  bytes: number;
  limit: number;
}

const KIB = 1024;
const FRAME = "/src/views/PreviewFrame.tsx";
const NODES = "/src/views/NodeProperties.tsx";
/** The parts that check a document against the UIDL schema, each fetched when an author opens it. */
const CHECKED = [FRAME, NODES];

/** In the order a person causes them. A file counts once, in the first step that fetches it. */
const STEPS = [
  { name: "Open the console", module: "/index.html", limit: 280 * KIB },
  { name: "Show the first canvas", module: "/src/views/MapView.tsx", limit: 210 * KIB },
  { name: "Open the preview", module: FRAME, limit: 125 * KIB },
  { name: "Edit a page node", module: NODES, limit: 20 * KIB },
];

const SCHEMA_AND_RENDERER = /\/node_modules\/(?:zod|uidl-runtime)\/.*\.m?js$/;
const RENDERER = /\/node_modules\/uidl-runtime\/dist\/(?:components|registry|renderer)\/.*\.m?js$/;
const CANVAS = /\/node_modules\/@xyflow\/.*\.m?js$|\/src\/views\/\w+View\.tsx$/;

export function checkBundle(chunks: readonly BuiltChunk[]): { steps: Step[]; problems: string[] } {
  const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));
  const madeFor = (module: string) => chunks.find((chunk) => chunk.facadeModuleId?.endsWith(module));
  /** A chunk and everything fetched with it, plus what it fetches later when `later` is set. */
  const reach = (start: BuiltChunk | undefined, later = false): Set<BuiltChunk> => {
    const seen = new Set<BuiltChunk>();
    const queue = start ? [start] : [];
    while (queue.length) {
      const chunk = queue.pop()!;
      if (seen.has(chunk)) continue;
      seen.add(chunk);
      for (const file of [...chunk.imports, ...(later ? chunk.dynamicImports : [])]) {
        const next = byFile.get(file);
        if (next && !(later && CHECKED.some((part) => next.facadeModuleId?.endsWith(part)))) queue.push(next);
      }
    }
    return seen;
  };

  const steps: Step[] = [];
  const problems: string[] = [];
  const counted = new Set<BuiltChunk>();
  for (const { name, module, limit } of STEPS) {
    const start = madeFor(module);
    if (!start) {
      problems.push(`${name}: ${module} is no longer a file of its own, so it is fetched too early.`);
      continue;
    }
    let bytes = 0;
    for (const chunk of reach(start)) {
      if (counted.has(chunk)) continue;
      counted.add(chunk);
      bytes += new TextEncoder().encode(chunk.code).length;
    }
    steps.push({ name, bytes, limit });
    if (bytes > limit) problems.push(`${name}: ${kib(bytes)} is over the ${kib(limit)} budget.`);
  }

  const forbid = (where: string, found: Set<BuiltChunk>, pattern: RegExp) => {
    const module = [...found].flatMap((chunk) => chunk.moduleIds).find((id) => pattern.test(id));
    if (module) problems.push(`${where} holds ${module.replace(/^.*\/(?=node_modules\/|src\/)/, "")}.`);
  };
  forbid("The first load", reach(madeFor("/index.html")), CANVAS);
  forbid("The console outside the preview", reach(madeFor("/index.html"), true), SCHEMA_AND_RENDERER);
  forbid("The console side of the preview", reach(madeFor(FRAME)), RENDERER);
  forbid("The page node editor", reach(madeFor(NODES)), RENDERER);
  return { steps, problems };
}

export const kib = (bytes: number): string => `${(bytes / KIB).toFixed(1)} KiB`;
