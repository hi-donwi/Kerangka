/**
 * Kerangka dev playground page
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The page `kerangka dev` serves at `/`. It is a map of what the running server exposes:
 * the REST endpoints of every entity, the spec documents, the screens, the UIDL documents and
 * the MCP tools, plus a card that says how to open Studio.
 *
 * It is pure on purpose. `describePlayground` reads the compiled model into plain data and
 * `renderPlayground` turns that data into one HTML string, so the page can be tested and
 * looked at without starting a server. Every value that came from the model (titles, entity
 * names, descriptions, enum members, tool text) goes through `esc`; the model is the user's
 * input and the page must not run it.
 */

import type { FieldDefinition, KIRDocument } from "@kerangka/compiler";

export interface PlaygroundAction {
  name: string;
  /** Absent where everyone may run it. An empty list means nobody may. */
  roles?: string[];
  inputs: Array<{ name: string; required: boolean }>;
  sampleBody: Record<string, unknown>;
}

export interface PlaygroundEntity {
  name: string;
  path: string;
  fieldCount: number;
  actions: PlaygroundAction[];
  sampleBody: Record<string, unknown>;
}

export interface PlaygroundInput {
  title: string;
  description?: string;
  appId: string;
  baseUrl: string;
  /** The version the model declares for itself. */
  modelVersion?: string;
  compilerVersion?: string;
  /** Roles the model declares. */
  roles: string[];
  /** The actor a request acts as when it names none (see `ServerOptions.devActor`). */
  devActor?: { id: string; roles: string[] };
  /** True when records live in process memory and vanish on exit. */
  memoryStore: boolean;
  entities: PlaygroundEntity[];
  screens: Array<{ id: string; kind: string }>;
  uidlDocuments: string[];
  mcpTools: Array<{ name: string; description: string }>;
  /** What to type to open Studio for this model. */
  studioCommand: string;
  /** Present when Studio was started next to this server; the address never carries a token. */
  studioHost?: { address: string; writable: boolean };
  /** True when this server serves the app page at `/app`. */
  appPage?: boolean;
  /** True when this server serves the API reference page at `/docs`. */
  apiPage?: boolean;
  /** The prefix every link of the page starts with, such as `/v1`. */
  basePath?: string;
}

export interface PlaygroundContext {
  baseUrl: string;
  basePath?: string;
  screens: Array<{ id: string; kind: string }>;
  uidlDocuments: string[];
  mcpTools: Array<{ name: string; description: string }>;
  memoryStore: boolean;
  devActor?: { id: string; roles: string[] };
  studioCommand?: string;
  studioHost?: { address: string; writable: boolean };
  appPage?: boolean;
  apiPage?: boolean;
}

/** What `kerangka dev` prints and the page shows when the caller did not name a model file. */
export const DEFAULT_STUDIO_COMMAND = "npx kerangka studio <model-file>";

const SAMPLE_STRING = "example";

/** Escape a value for HTML text and for a double- or single-quoted attribute. */
export function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** One POSIX shell word: left bare when it is plainly safe, single-quoted otherwise. */
export function shellQuote(word: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(word)) return word;
  return `'${word.replace(/'/g, `'\\''`)}'`;
}

function clampLength(text: string, field: FieldDefinition): string {
  let out = text;
  if (typeof field.max === "number" && out.length > field.max) out = out.slice(0, Math.max(0, field.max));
  if (typeof field.min === "number" && out.length < field.min) out = out.padEnd(field.min, "x");
  return out;
}

function clampNumber(value: number, field: FieldDefinition): number {
  let out = value;
  if (typeof field.min === "number" && out < field.min) out = field.min;
  if (typeof field.max === "number" && out > field.max) out = field.max;
  return out;
}

/**
 * A value that satisfies the field's declared type and bounds, for an example request.
 *
 * It is a hint for a person typing a first request, not a fixture: a reference gets a
 * placeholder to replace, and a type this does not know gets a string.
 */
export function sampleValue(field: FieldDefinition): unknown {
  const type = (field.type ?? "string").toLowerCase();
  switch (type) {
    case "string":
    case "text":
      return clampLength(SAMPLE_STRING, field);
    case "email":
      return "user@example.com";
    case "uuid":
      return "00000000-0000-4000-8000-000000000000";
    case "date":
      return "2025-01-01";
    case "datetime":
    case "timestamp":
      return "2025-01-01T00:00:00Z";
    case "time":
      return "09:00:00";
    case "int":
    case "integer":
      return Math.round(clampNumber(1, field));
    case "float":
      return clampNumber(1.5, field);
    case "decimal":
    case "numeric":
    case "money": {
      const scale = typeof field.scale === "number" && field.scale > 0 ? field.scale : 0;
      return scale === 0 ? "1" : `1.${"0".repeat(scale)}`;
    }
    case "bool":
    case "boolean":
      return true;
    case "enum":
      return field.values?.[0] ?? SAMPLE_STRING;
    case "list":
    case "array":
      return [];
    case "json":
    case "object":
    case "map":
      return {};
    case "ref":
    case "reference":
      return `<${field.target ?? "record"} id>`;
    default:
      return SAMPLE_STRING;
  }
}

function isFieldDefinition(value: unknown): value is FieldDefinition {
  return typeof value === "object" && value !== null && typeof (value as FieldDefinition).type === "string";
}

/** The fields a caller must send: required, not computed, and with no default to fall back on. */
function requiredBody(fields: Record<string, unknown> | undefined, types: KIRDocument["types"]): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(fields ?? {})) {
    if (!isFieldDefinition(field)) continue;
    if (!field.required || field.default !== undefined || field.compute !== undefined) continue;
    const valueType = types?.[field.type];
    body[name] = valueType ? requiredBody(valueType.fields, types) : sampleValue(field);
  }
  return body;
}

/** Read the compiled model into the data the page shows. */
export function describePlayground(kir: KIRDocument, context: PlaygroundContext): PlaygroundInput {
  const entities: PlaygroundEntity[] = Object.entries(kir.entities ?? {})
    .filter(([, entity]) => !entity.embedded)
    .map(([name, entity]) => ({
      name,
      path: `${context.basePath ?? ""}/api/${name.toLowerCase()}`,
      fieldCount: Object.keys(entity.fields ?? {}).length,
      sampleBody: requiredBody(entity.fields, kir.types),
      actions: Object.entries(entity.actions ?? {}).map(([actionName, action]) => ({
        name: actionName,
        roles: action.roles,
        inputs: Object.entries(action.input ?? {}).map(([inputName, input]) => ({
          name: inputName,
          required: isFieldDefinition(input) && input.required === true,
        })),
        sampleBody: requiredBody(action.input, kir.types),
      })),
    }));

  return {
    title: kir.meta?.title || kir.app,
    description: kir.meta?.description,
    appId: kir.app,
    baseUrl: context.baseUrl,
    basePath: context.basePath,
    modelVersion: kir.meta?.version,
    compilerVersion: kir.meta?.compilerVersion,
    roles: kir.roles ?? [],
    devActor: context.devActor,
    memoryStore: context.memoryStore,
    entities,
    screens: context.screens,
    uidlDocuments: context.uidlDocuments,
    mcpTools: context.mcpTools,
    studioCommand: context.studioCommand ?? DEFAULT_STUDIO_COMMAND,
    studioHost: context.studioHost,
    appPage: context.appPage,
    apiPage: context.apiPage,
  };
}

/* ---------------------------------------------------------------------------------------- */
/* Rendering                                                                                 */
/* ---------------------------------------------------------------------------------------- */

/** Kerangka Studio's mark (apps/studio/src/mark.svg); a test keeps the two identical. */
export const STUDIO_MARK =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="Kerangka"><rect width="64" height="64" rx="12" fill="#1c1b19"/><g transform="translate(8 8) scale(0.75)"><g fill="none" stroke="#f4f1ea" stroke-width="5"><path d="M16 12V52"/><path d="M16 32L48 12"/><path d="M16 32L48 52"/></g><g fill="#f4f1ea"><circle cx="16" cy="12" r="7"/><circle cx="16" cy="52" r="7"/><circle cx="48" cy="12" r="7"/><circle cx="48" cy="52" r="7"/></g><circle fill="#f08a5d" cx="16" cy="32" r="7.5"/></g></svg>';

const ICONS: Record<string, string> = {
  database: '<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 3 0 0 0 18 0V5"/><path d="M3 12a9 3 0 0 0 18 0"/>',
  layout: '<rect x="3" y="3" width="7" height="9"/><rect x="14" y="3" width="7" height="5"/><rect x="14" y="12" width="7" height="9"/><rect x="3" y="16" width="7" height="5"/>',
  file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M16 13H8"/><path d="M16 17H8"/><path d="M10 9H8"/>',
  cpu: '<rect x="4" y="4" width="16" height="16" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M15 2v2M15 20v2M2 15h2M2 9h2M20 15h2M20 9h2M9 2v2M9 20v2"/>',
  bolt: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
  compass: '<circle cx="12" cy="12" r="10"/><path d="m16.24 7.76-2.12 6.36-6.36 2.12 2.12-6.36z"/>',
  copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
  out: '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
  terminal: '<path d="m4 17 6-6-6-6"/><path d="M12 19h8"/>',
  search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
};

function sprite(): string {
  const symbols = Object.entries(ICONS)
    .map(([id, body]) => `<symbol id="i-${id}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${body}</symbol>`)
    .join("");
  return `<svg width="0" height="0" style="position:absolute" aria-hidden="true" focusable="false">${symbols}</svg>`;
}

function icon(id: string, className = "icon"): string {
  return `<svg class="${className}" aria-hidden="true" focusable="false"><use href="#i-${id}"/></svg>`;
}

const STYLE = `
:root{color-scheme:light;--ground:#f4f1ea;--surface:#ffffff;--surface-2:#fbfaf7;--sunken:#efe9df;--ink:#1c1b19;--ink-2:#3f3b35;--muted:#5f5a51;--line:#d8d1c4;--line-2:#e6e0d5;--teal:#0b6e64;--teal-soft:#d5ebe6;--orange:#a34a00;--orange-soft:#f6e4d3;--blue:#2456c7;--blue-soft:#dde6f8;--purple:#6a3fc0;--purple-soft:#e9e2f8;--red:#b42318;--red-soft:#fbe4e1;--radius:8px;--sans:system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;--mono:ui-monospace,"SF Mono",Menlo,Consolas,"Liberation Mono",monospace;--bg:var(--ground);--text:var(--ink);--border:var(--line);--border-strong:var(--line);--accent:var(--teal);--accent-soft:color-mix(in srgb,var(--teal-soft) 60%,var(--surface));--ok:var(--teal);--code-bg:var(--surface-2)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--text);font:14px/1.5 var(--sans);-webkit-font-smoothing:antialiased}
a{color:var(--accent);text-decoration:none}
a:hover{text-decoration:underline}
a:focus-visible,button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px;border-radius:6px}
code,pre{font-family:var(--mono)}
.icon{width:16px;height:16px;flex:none}
.wrap{max-width:1200px;margin:0 auto;padding:0 24px}
.topbar{border-bottom:1px solid var(--border);background:var(--surface)}
.topbar .wrap{display:flex;align-items:center;gap:16px;min-height:56px;flex-wrap:wrap;padding-top:8px;padding-bottom:8px}
.brand{display:flex;align-items:center;gap:10px;min-width:0}
.mark{width:26px;height:26px;flex:none;border-radius:6px}
.brand-text{display:grid;min-width:0;line-height:1.35}
.brand-name{font-weight:650;font-size:14px}
.brand-project{color:var(--muted);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:260px}
.spacer{flex:1}
.chip{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 10px;border:1px solid var(--border-strong);border-radius:999px;font-size:12.5px;color:var(--muted);background:var(--surface);white-space:nowrap}
.chip.link{color:var(--text)}.chip.link:hover{border-color:var(--accent);text-decoration:none}.chip.mono{font-family:var(--mono);font-size:12px}
.dot{width:8px;height:8px;border-radius:50%;background:var(--ok);box-shadow:0 0 0 3px color-mix(in srgb,var(--ok) 22%,transparent)}
.hero{padding:36px 0 8px}
.hero h1{margin:0 0 6px;font-size:30px;line-height:1.2;letter-spacing:-.01em}
.hero p{margin:0;max-width:70ch;color:var(--muted);font-size:16px}
.open{margin:18px 0 0}
.open a{display:inline-flex;align-items:center;gap:8px;height:38px;padding:0 16px;border-radius:var(--radius);background:var(--accent);color:#fff;font-weight:600}
.open a:hover{text-decoration:none;filter:brightness(.9)}
.facts{display:flex;flex-wrap:wrap;gap:8px 20px;margin:18px 0 0;padding:0;list-style:none;color:var(--muted);font-size:13px}
.facts b{color:var(--text);font-weight:600;margin-right:6px}
.facts code{color:var(--text)}
.stats{display:grid;grid-template-columns:repeat(5,minmax(0,1fr));gap:12px;margin:24px 0 8px}
.stat{display:flex;align-items:center;gap:12px;padding:12px 16px 14px;background:var(--surface);border:1px solid var(--border);border-top:3px solid var(--tone);border-radius:var(--radius)}
.stat .icon{width:20px;height:20px;color:var(--tone)}
.tone-database{--tone:var(--teal)}.tone-bolt,.tone-cpu{--tone:var(--purple)}.tone-layout,.tone-file{--tone:var(--blue)}
.stat strong{display:block;font-size:22px;line-height:1.1;font-variant-numeric:tabular-nums}
.stat span{font-size:12.5px;color:var(--muted)}
.layout{display:grid;grid-template-columns:minmax(0,1fr) 360px;gap:24px;align-items:start;margin-top:24px}
.stack{display:grid;grid-template-columns:minmax(0,1fr);gap:24px;min-width:0}
.section-title{display:flex;align-items:center;gap:10px;margin:0 0 10px;font-size:11px;font-weight:600;letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.section-title .count{height:20px;min-width:20px;padding:0 6px;border-radius:999px;background:var(--surface-2);border:1px solid var(--border);font-size:11.5px;line-height:18px;text-align:center;letter-spacing:0;color:var(--muted)}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);overflow:hidden}
.card + .card{margin-top:16px}
.card.entity{border-top:3px solid var(--purple)}
.card.views{border-top:3px solid var(--blue)}
.card-head{display:flex;align-items:center;gap:12px;padding:14px 18px;border-bottom:1px solid var(--border);flex-wrap:wrap}
.card-head .icon{color:var(--accent);width:18px;height:18px}
.card-head h3{margin:0;font-size:16px}
.card-head .meta{margin-left:auto;font-size:12.5px;color:var(--muted)}
.card-body{padding:16px 18px}
.card-body > p:first-child{margin-top:0}
.muted{color:var(--muted)}
.small{font-size:13px}
.rows{margin:0;padding:0;list-style:none}
.row{display:grid;grid-template-columns:68px minmax(0,1.5fr) minmax(0,1fr);gap:4px 14px;align-items:center;padding:10px 18px;border-top:1px solid var(--line-2)}
.card-head + .rows .row:first-child{border-top:0}
.row:hover{background:var(--surface-2)}
.row code{font-size:13px;overflow-wrap:anywhere}
.row .what{font-size:13px;color:var(--muted)}
.row .what .tag{display:inline-block;margin:2px 6px 0 0;padding:0 7px;border-radius:6px;background:var(--surface-2);border:1px solid var(--border);font-family:var(--mono);font-size:11.5px;color:var(--muted)}
.method{display:inline-flex;align-items:center;justify-content:center;height:20px;min-width:56px;padding:0 6px;border-radius:4px;font:700 10px/1 var(--mono);letter-spacing:.03em;color:var(--c);background:var(--s)}
.get{--c:var(--blue);--s:var(--blue-soft)}.post{--c:var(--teal);--s:var(--teal-soft)}.put{--c:var(--orange);--s:var(--orange-soft)}.delete{--c:var(--red);--s:var(--red-soft)}.sse{--c:var(--purple);--s:var(--purple-soft)}
.row.action{background:linear-gradient(90deg,var(--accent-soft),transparent 55%)}
.codeblock{position:relative;margin:0 0 12px}
.codeblock:last-child{margin-bottom:0}
.codeblock .label-line{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px;font-size:12.5px;color:var(--muted)}
pre{margin:0;padding:12px 14px;overflow-x:auto;background:var(--code-bg);border:1px solid var(--border);border-radius:8px;font-size:12.5px;line-height:1.6;white-space:pre-wrap;overflow-wrap:anywhere}
.copy{display:inline-flex;align-items:center;gap:6px;height:26px;padding:0 9px;border:1px solid var(--border-strong);border-radius:7px;background:var(--surface-2);color:var(--text);font:500 12px/1 var(--sans);cursor:pointer}
.copy:hover{border-color:#b9b1a2}
.copy.done{color:var(--ok);border-color:var(--ok)}
.copy[hidden]{display:none}
.links{margin:0;padding:0;list-style:none}
.links li{border-top:1px solid var(--border)}
.links li:first-child{border-top:0}
.links a{display:flex;align-items:center;gap:10px;padding:11px 18px;color:var(--text)}
.links a:hover{background:var(--surface-2);text-decoration:none}
.links a .path{margin-left:auto;font-family:var(--mono);font-size:12px;color:var(--muted)}
.links a .icon{color:var(--faint)}
.studio{border-color:color-mix(in srgb,var(--accent) 45%,var(--border))}
.studio .card-head{background:var(--accent-soft)}
.studio .chips{display:flex;flex-wrap:wrap;gap:6px;margin:0 0 12px}
.studio dl{margin:14px 0 0;display:grid;grid-template-columns:auto 1fr;gap:8px 12px;font-size:13px}
.studio dt{color:var(--muted)}
.studio dd{margin:0;overflow-wrap:anywhere}
.studio code{font-size:12px}
.note{margin:12px 0 0;padding:10px 12px;border-left:3px solid var(--accent);background:var(--accent-soft);border-radius:0 8px 8px 0;font-size:13px;color:var(--text)}
.two{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}
.two .card + .card{margin-top:0}
.two .section-title{font-size:12px}
.pill-list{display:flex;flex-wrap:wrap;gap:8px;margin:0;padding:0;list-style:none}
.pill-list a,.pill-list span{display:inline-flex;align-items:center;gap:8px;max-width:100%;padding:6px 10px;border:1px solid var(--border);border-radius:8px;background:var(--surface-2);font:12.5px var(--mono);color:var(--text)}
.pill-list a:hover{border-color:var(--accent);text-decoration:none}
.pill-list em{font:600 10px var(--mono);text-transform:uppercase;letter-spacing:.04em;color:var(--muted);padding:1px 6px;border-radius:5px;background:var(--surface);border:1px solid var(--border)}
.tools{width:100%;border-collapse:collapse;font-size:13.5px}
.tools th{padding:8px 18px;text-align:left;font-size:12px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--muted);border-bottom:1px solid var(--border)}
.tools td{padding:10px 18px;border-top:1px solid var(--border);vertical-align:top}
.tools tr:first-child td{border-top:0}
.tools td:first-child{white-space:nowrap}
.tools code{font-size:12.5px}
.tools-scroll{max-height:420px;overflow:auto}
.filter{display:flex;align-items:center;gap:8px;margin-left:auto;text-transform:none;letter-spacing:0;font-weight:400;padding:0 10px;height:30px;border:1px solid var(--border-strong);border-radius:8px;background:var(--surface-2);color:var(--muted)}
.filter[hidden]{display:none}
.filter input{width:170px;border:0;outline:0;background:transparent;color:var(--text);font:13px var(--sans)}
.empty{margin:0;padding:16px 18px;color:var(--muted);font-size:13.5px}
footer{margin:40px 0 32px;padding-top:16px;border-top:1px solid var(--border);color:var(--faint);font-size:12.5px}
@media (max-width:1020px){.layout{grid-template-columns:minmax(0,1fr)}.stats{grid-template-columns:repeat(3,minmax(0,1fr))}}
@media (max-width:760px){.two{grid-template-columns:minmax(0,1fr)}}
@media (max-width:640px){.wrap{padding:0 16px}.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.hero h1{font-size:25px}.row{grid-template-columns:64px minmax(0,1fr)}.row .what{grid-column:2}.tools td:first-child{white-space:normal}}
@media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
`;

const SCRIPT = `
(function () {
  var buttons = document.querySelectorAll("[data-copy]");
  for (var i = 0; i < buttons.length; i++) {
    (function (button) {
      button.hidden = false;
      button.addEventListener("click", function () {
        var source = document.getElementById(button.getAttribute("data-copy"));
        var text = source ? source.textContent || "" : "";
        var label = button.querySelector(".label");
        var done = function () {
          button.classList.add("done");
          if (label) label.textContent = "Copied";
          setTimeout(function () {
            button.classList.remove("done");
            if (label) label.textContent = "Copy";
          }, 1600);
        };
        if (navigator.clipboard && window.isSecureContext) {
          navigator.clipboard.writeText(text).then(done, function () {});
          return;
        }
        var area = document.createElement("textarea");
        area.value = text;
        area.setAttribute("readonly", "");
        area.style.position = "fixed";
        area.style.opacity = "0";
        document.body.appendChild(area);
        area.select();
        try { if (document.execCommand("copy")) done(); } catch (e) {}
        document.body.removeChild(area);
      });
    })(buttons[i]);
  }
  var filters = document.querySelectorAll("[data-filter]");
  for (var j = 0; j < filters.length; j++) {
    (function (box) {
      var input = box.querySelector("input");
      var rows = document.querySelectorAll(box.getAttribute("data-filter") + " tbody tr");
      box.hidden = false;
      input.addEventListener("input", function () {
        var term = input.value.toLowerCase();
        for (var k = 0; k < rows.length; k++) {
          rows[k].hidden = term !== "" && (rows[k].textContent || "").toLowerCase().indexOf(term) === -1;
        }
      });
    })(filters[j]);
  }
})();
`;

/** Renders a labelled, copyable code block; each call gets the next element id. */
type CodeBlock = (label: string, text: string) => string;

function codeBlocks(): CodeBlock {
  let next = 0;
  return (label, text) => {
    const id = `code-${++next}`;
    return `<div class="codeblock">
  <div class="label-line"><span>${esc(label)}</span><button class="copy" type="button" data-copy="${id}" hidden aria-label="Copy: ${esc(label)}">${icon("copy")}<span class="label">Copy</span></button></div>
  <pre id="${id}"><code>${esc(text)}</code></pre>
</div>`;
  };
}

function curl(method: string, url: string, body?: Record<string, unknown>): string {
  const parts = ["curl"];
  if (method !== "GET") parts.push("-X", method);
  parts.push(shellQuote(url));
  if (body !== undefined) {
    parts.push("-H", "'content-type: application/json'", "-d", shellQuote(JSON.stringify(body)));
  }
  return parts.join(" ");
}

function methodPill(kind: "get" | "post" | "put" | "delete" | "sse"): string {
  const label = kind === "sse" ? "SSE" : kind.toUpperCase();
  return `<span class="method ${kind}">${label}</span>`;
}

function endpointRow(kind: "get" | "post" | "put" | "delete" | "sse", path: string, what: string, link?: string, action = false): string {
  const shown = link ? `<a href="${esc(link)}"><code>${esc(path)}</code></a>` : `<code>${esc(path)}</code>`;
  return `<li class="row${action ? " action" : ""}">${methodPill(kind)}${shown}<span class="what">${what}</span></li>`;
}

function renderEntity(entity: PlaygroundEntity): string {
  const base = entity.path;
  const rows = [
    endpointRow("get", base, "List records", base),
    endpointRow("post", base, "Create a record"),
    endpointRow("get", `${base}/{id}`, "Read one record"),
    endpointRow("put", `${base}/{id}`, "Update a record"),
    endpointRow("delete", `${base}/{id}`, "Delete a record"),
    endpointRow("sse", `${base}/events`, "Live change stream", `${base}/events`),
    ...entity.actions.map((action) => {
      const inputs = action.inputs.map((input) => `<span class="tag">${esc(input.name)}${input.required ? "*" : ""}</span>`).join("");
      const named = action.roles?.map((role) => `<span class="tag">${esc(role)}</span>`).join("");
      const roles = named === undefined ? "" : `roles: ${named || "nobody"}`;
      const detail = [inputs ? `input: ${inputs}` : "", roles].filter(Boolean).join(" ");
      return endpointRow("post", `${base}/{id}/actions/${action.name}`, `Run <b>${esc(action.name)}</b>${detail ? `<br>${detail}` : ""}`, undefined, true);
    }),
  ];
  return `<article class="card entity">
  <div class="card-head">${icon("database")}<h3>${esc(entity.name)}</h3><span class="meta">${entity.fieldCount} ${entity.fieldCount === 1 ? "field" : "fields"}${entity.actions.length > 0 ? `, ${entity.actions.length} ${entity.actions.length === 1 ? "action" : "actions"}` : ""}</span></div>
  <ul class="rows">${rows.join("")}</ul>
</article>`;
}

function renderQuickStart(input: PlaygroundInput, codeBlock: CodeBlock): string {
  const entity = input.entities[0];
  if (!entity) {
    return `<p class="empty">This model declares no entities, so there is nothing to call yet.</p>`;
  }
  const url = `${input.baseUrl}${entity.path}`;
  const action = entity.actions[0];
  const blocks = [
    codeBlock(`Create a ${entity.name}`, curl("POST", url, entity.sampleBody)),
    codeBlock(`List ${entity.name} records`, curl("GET", url)),
  ];
  if (action) {
    blocks.push(codeBlock(`Run ${action.name}`, curl("POST", `${url}/<id>/actions/${action.name}`, action.sampleBody)));
  }
  const notes = [action ? "Replace <code>&lt;id&gt;</code> with the id the create call returns." : ""];
  if (input.devActor) {
    const roles = input.devActor.roles.length > 0 ? input.devActor.roles.map((role) => `<code>${esc(role)}</code>`).join(", ") : "no roles";
    notes.push(`A request that names no actor acts as <code>${esc(input.devActor.id)}</code> with ${roles}.`);
  }
  const note = notes.filter(Boolean).join(" ");
  return `<div class="card-body">${blocks.join("")}${note ? `<p class="small muted" style="margin:12px 0 0">${note}</p>` : ""}</div>`;
}

function renderStudio(input: PlaygroundInput, codeBlock: CodeBlock): string {
  const running = input.studioHost;
  const lead = running
    ? `Studio was started next to this server, so it stops with it. Open the launch link printed in the terminal that runs <code>kerangka dev</code>.`
    : `Inspect this model and preview its screens with synthetic data. <code>npm run dev</code> does not start it; run it in a second terminal, or restart with <code>--studio</code> to start both.`;
  const chips = running
    ? `<span class="chip"><span class="dot" aria-hidden="true"></span>Running</span><span class="chip">Started with this server</span>`
    : `<span class="chip">Same npm package</span><span class="chip">Separate command</span>`;
  const facts = running
    ? `<dt>Address</dt><dd><code>${esc(running.address)}</code>, loopback only. It needs the access token, so use the launch link rather than this address.</dd>
      <dt>Access</dt><dd>${running.writable ? "Writable. Saves rewrite the model file in place." : "Read-only. Restart with <code>--studio-writable</code> to let Studio save model edits back to the file."}</dd>`
    : `<dt>Address</dt><dd><code>http://127.0.0.1:8080</code>, loopback only. Change it with <code>--port</code>.</dd>
      <dt>Access</dt><dd>Read-only. Add <code>--studio-writable</code> to let Studio save model edits back to the file.</dd>`;
  return `<section class="card studio" id="studio" aria-labelledby="studio-title">
  <div class="card-head">${icon("compass")}<h3 id="studio-title">Kerangka Studio</h3></div>
  <div class="card-body">
    <div class="chips">${chips}</div>
    <p class="small muted" style="margin-top:0">${lead}</p>
    ${running ? "" : codeBlock("Open Studio for this model", input.studioCommand)}
    <dl>
      ${facts}
    </dl>
    <p class="note">The launch link carries a per-launch access token. It is printed only in the terminal that runs the command, never on this page.</p>
  </div>
</section>`;
}

function renderMcpTools(tools: PlaygroundInput["mcpTools"]): string {
  if (tools.length === 0) return `<p class="empty">This model exports no MCP tools.</p>`;
  const rows = tools
    .map((tool) => `<tr><td><code>${esc(tool.name)}</code></td><td class="muted">${esc(tool.description)}</td></tr>`)
    .join("");
  return `<div class="tools-scroll"><table class="tools" id="mcp-table"><thead><tr><th scope="col">Tool</th><th scope="col">Description</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

function stat(iconId: string, value: number, label: string): string {
  return `<div class="stat tone-${iconId}">${icon(iconId)}<div><strong>${value}</strong><span>${esc(label)}</span></div></div>`;
}

export function renderPlayground(input: PlaygroundInput): string {
  const codeBlock = codeBlocks();
  const actionCount = input.entities.reduce((total, entity) => total + entity.actions.length, 0);
  const host = input.baseUrl.replace(/^https?:\/\//, "");
  const root = input.basePath ?? "";

  const facts = [
    `<li><b>App</b><code>${esc(input.appId)}</code></li>`,
    input.modelVersion ? `<li><b>Model version</b><code>${esc(input.modelVersion)}</code></li>` : "",
    input.compilerVersion ? `<li><b>Compiler</b><code>${esc(input.compilerVersion)}</code></li>` : "",
    input.roles.length > 0 ? `<li><b>Roles</b>${input.roles.map((role) => `<code>${esc(role)}</code>`).join(", ")}</li>` : "",
  ].filter(Boolean).join("");

  const entities = input.entities.length > 0
    ? input.entities.map(renderEntity).join("")
    : `<div class="card"><p class="empty">This model declares no entities.</p></div>`;

  const specs = [
    ...(input.apiPage ? [["file", "API reference", "/docs"]] : []),
    ["file", "OpenAPI 3.1", "/openapi.json"],
    ["file", "GraphQL schema", "/schema.graphql"],
    ["cpu", "MCP tools (JSON)", "/api/mcp/tools"],
    ["layout", "Screens index", "/screens"],
    ["layout", "UIDL documents index", "/uidl"],
  ]
    .map(([iconId, label, path]) => [iconId, label, `${root}${path}`])
    .map(([iconId, label, path]) => `<li><a href="${esc(path)}">${icon(iconId ?? "file")}<span>${esc(label)}</span><span class="path">${esc(path)}</span>${icon("out")}</a></li>`)
    .join("");

  const screens = input.screens.length > 0
    ? `<ul class="pill-list" style="padding:16px 18px">${input.screens.map((screen) => `<li><a href="${esc(root)}/screens/${esc(encodeURIComponent(screen.id))}">${esc(screen.id)} <em>${esc(screen.kind)}</em></a></li>`).join("")}</ul>`
    : `<p class="empty">No screens are compiled for this model.</p>`;

  const uidl = input.uidlDocuments.length > 0
    ? `<ul class="pill-list" style="padding:16px 18px">${input.uidlDocuments.map((id) => `<li><a href="${esc(root)}/uidl/${esc(encodeURIComponent(id))}">${esc(id)}</a></li>`).join("")}</ul>`
    : `<p class="empty">No UIDL documents are generated for this model.</p>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(STUDIO_MARK)}">
<title>${esc(input.title)} | Kerangka Dev Playground</title>
<style>${STYLE}</style>
</head>
<body>
${sprite()}
<header class="topbar">
  <div class="wrap">
    <div class="brand">${STUDIO_MARK.replace('role="img" aria-label="Kerangka"', 'class="mark" aria-hidden="true"')}<div class="brand-text"><span class="brand-name">Kerangka Dev Playground</span><span class="brand-project">${esc(input.title)}</span></div></div>
    <div class="spacer"></div>
    <a class="chip link" href="#studio">${icon("compass")}Studio${input.studioHost ? `<span class="dot" aria-hidden="true"></span>` : ""}</a>
    <span class="chip"><span class="dot" aria-hidden="true"></span>Dev server</span>
    <span class="chip mono">${esc(host)}</span>
    ${input.memoryStore ? `<span class="chip" title="Records are kept in process memory and cleared when the server stops">In-memory store</span>` : ""}
  </div>
</header>
<main class="wrap">
  <section class="hero" aria-labelledby="page-title">
    <h1 id="page-title">${esc(input.title)}</h1>
    <p>${esc(input.description || "Zero-config development server for this model: REST, GraphQL, MCP and screens, compiled from one source file.")}</p>
    ${input.appPage ? `<div class="open"><a href="${esc(root)}/app">${icon("layout")}Open the app</a></div>` : ""}
    <ul class="facts">${facts}</ul>
    <div class="stats" role="list" aria-label="Model summary">
      ${stat("database", input.entities.length, input.entities.length === 1 ? "Entity" : "Entities")}
      ${stat("bolt", actionCount, actionCount === 1 ? "Action" : "Actions")}
      ${stat("layout", input.screens.length, input.screens.length === 1 ? "Screen" : "Screens")}
      ${stat("file", input.uidlDocuments.length, input.uidlDocuments.length === 1 ? "UIDL document" : "UIDL documents")}
      ${stat("cpu", input.mcpTools.length, input.mcpTools.length === 1 ? "MCP tool" : "MCP tools")}
    </div>
  </section>

  <div class="layout">
    <div class="stack">
      <section aria-labelledby="entities-title">
        <h2 class="section-title" id="entities-title">Entities and REST endpoints <span class="count">${input.entities.length}</span></h2>
        ${entities}
      </section>
      <div class="two">
        <section aria-labelledby="screens-title">
          <h2 class="section-title" id="screens-title">Screens <span class="count">${input.screens.length}</span></h2>
          <div class="card views"><p class="small muted" style="margin:0;padding:14px 18px 0">Compiled per caller. Dashboards live here, not under <code>${esc(root)}/uidl</code>.</p>${screens}</div>
        </section>
        <section aria-labelledby="uidl-title">
          <h2 class="section-title" id="uidl-title">UIDL documents <span class="count">${input.uidlDocuments.length}</span></h2>
          <div class="card views"><p class="small muted" style="margin:0;padding:14px 18px 0">Static lists and forms for <code>uidl-runtime</code>. A dashboard is not in this list.</p>${uidl}</div>
        </section>
      </div>
      <section aria-labelledby="mcp-title">
        <h2 class="section-title" id="mcp-title">MCP tools <span class="count">${input.mcpTools.length}</span>
          <label class="filter" data-filter="#mcp-table" hidden>${icon("search")}<input type="search" placeholder="Filter tools" aria-label="Filter MCP tools"></label>
        </h2>
        <div class="card">${renderMcpTools(input.mcpTools)}</div>
      </section>
    </div>
    <aside class="stack" aria-label="Quick start, specifications and Studio">
      <section aria-labelledby="quick-title">
        <h2 class="section-title" id="quick-title">Quick start</h2>
        <div class="card">${renderQuickStart(input, codeBlock)}</div>
      </section>
      <section aria-labelledby="specs-title">
        <h2 class="section-title" id="specs-title">Specifications</h2>
        <div class="card"><ul class="links">${specs}</ul></div>
      </section>
      ${renderStudio(input, codeBlock)}
    </aside>
  </div>

  <footer>${input.memoryStore ? "Records live in memory and are cleared when the server stops. " : ""}Press Ctrl+C in the terminal to stop the server.</footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}
