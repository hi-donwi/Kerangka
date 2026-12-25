/**
 * Kerangka API reference page
 * Specification Version: 0.1
 * Status: Draft
 * License: Apache-2.0
 *
 * The page both hosts serve at `/docs` (ADR-0071): the document of `/openapi.json` written out as
 * HTML, with a form that sends each request. It needs nothing but itself. The text of a model is
 * the user's input, so every value goes through `esc` and the page is rendered here rather than
 * built in the browser. The one script only reads the forms; the policy allows it by nonce.
 */

type Json = Record<string, unknown>;

export interface ApiPage {
  html: string;
  /** The value of the `Content-Security-Policy` header that goes with this `html`. */
  contentSecurityPolicy: string;
}

const METHODS = ["get", "post", "put", "patch", "delete"] as const;

const isObject = (value: unknown): value is Json => value !== null && typeof value === "object" && !Array.isArray(value);
const object = (value: unknown): Json => (isObject(value) ? value : {});
const array = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function esc(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Escaped text, with `code` spans and paragraphs, which is all the document's prose uses. */
function prose(text: unknown): string {
  if (typeof text !== "string" || !text) return "";
  return text
    .split("\n\n")
    .map((paragraph) => `<p>${esc(paragraph).replace(/`([^`]*)`/g, "<code>$1</code>")}</p>`)
    .join("");
}

const inline = (text: unknown): string => prose(text).replace(/<\/?p>/g, " ").trim();

/** Follows a local `$ref`; anything else is returned as it is. */
function deref(document: Json, value: unknown): Json {
  const node = object(value);
  if (typeof node.$ref !== "string") return node;
  const target = node.$ref.replace(/^#\//, "").split("/").reduce<unknown>((at, key) => object(at)[key], document);
  // What stands beside the `$ref`, such as a description of this use of it, wins.
  const { $ref: _ref, ...beside } = node;
  return { ...object(target), ...beside };
}

const refName = (schema: Json): string | undefined =>
  typeof schema.$ref === "string" ? schema.$ref.split("/").pop() : undefined;

/** The type of a value in words. */
function typeWords(document: Json, schema: Json, depth = 0): string {
  const name = refName(schema);
  if (name) return `${name} object`;
  if (Array.isArray(schema.anyOf)) {
    return schema.anyOf.map((option) => typeWords(document, object(option), depth)).join(" or ");
  }
  if (Array.isArray(schema.type)) {
    return schema.type.map((type) => (type === "null" ? "null" : typeWords(document, { ...schema, type }, depth))).join(" or ");
  }
  if (schema.const !== undefined) return `always ${String(schema.const)}`;
  if (Array.isArray(schema.enum)) return `one of: ${schema.enum.filter((value) => value !== null).join(", ")}`;
  if (schema["x-kerangka-decimal"] || (typeof schema.pattern === "string" && schema.pattern.startsWith("^-?"))) {
    return `decimal number written as text${schema["x-kerangka-decimal"] ? `, ${String(schema["x-kerangka-decimal"])}` : ""}`;
  }
  if (typeof schema["x-kerangka-ref"] === "string") return `id of a ${schema["x-kerangka-ref"]}`;
  const formats: Json = {
    date: "date (2026-01-31)",
    "date-time": "date and time (2026-01-31T09:30:00Z)",
    time: "time (09:30:00)",
    email: "email address",
    uuid: "UUID",
    uri: "web address",
  };
  switch (schema.type) {
    case "string":
      return String(formats[String(schema.format)] ?? "text");
    case "integer":
      return "whole number";
    case "number":
      return "number";
    case "boolean":
      return "true or false";
    case "array":
      return depth > 3 ? "list" : `list of ${typeWords(document, object(schema.items), depth + 1)}`;
    case "object":
      return "object";
    case "null":
      return "null";
    default:
      return "any value";
  }
}

const LIMITS: Record<string, string> = {
  minimum: "at least",
  maximum: "at most",
  minLength: "shortest",
  maxLength: "longest",
  minItems: "fewest items",
  maxItems: "most items",
  "x-kerangka-min": "at least",
  "x-kerangka-max": "at most",
  default: "default",
  "x-kerangka-default": "default",
};

/** Joins the parts of a cell, without the full stop of a sentence before the semicolon. */
const joined = (parts: string[]): string =>
  parts.filter(Boolean).map((part, index, all) => (index < all.length - 1 ? part.replace(/\.$/, "") : part)).join("; ");

function notes(schema: Json): string {
  const out = Object.entries(LIMITS)
    .filter(([key]) => schema[key] !== undefined)
    .map(([key, label]) => `${label} ${esc(JSON.stringify(schema[key]))}`);
  if (schema["x-kerangka-unique"]) out.push("unique");
  if (schema.readOnly) out.push("set by the server");
  if (schema.description) out.unshift(inline(schema.description));
  return joined(out);
}

/** A row for each field, the fields inside a field included as `lines[].sku`. `own` is not opened. */
function fieldRows(document: Json, schema: Json, own: string, prefix = "", depth = 0): string[] {
  const required = new Set(array(schema.required));
  return Object.entries(object(schema.properties)).flatMap(([name, value]) => {
    const written = object(value);
    const field = refName(written) === own ? written : deref(document, written);
    const items = object(field.items);
    const inner = field.type === "array" ? (refName(items) === own ? {} : deref(document, items)) : field;
    const row =
      `<tr><th scope="row"><code>${esc(prefix + name)}</code></th><td>${esc(typeWords(document, written))}</td>` +
      `<td>${required.has(name) ? "yes" : "no"}</td><td>${notes(field)}</td></tr>`;
    const nested =
      depth < 3 && inner.properties && refName(written) !== own
        ? fieldRows(document, inner, own, `${prefix}${name}${field.type === "array" ? "[]" : ""}.`, depth + 1)
        : [];
    return [row, ...nested];
  });
}

const table = (label: string, head: string[], rows: string[]): string =>
  rows.length === 0
    ? ""
    : `<div class="scroll" role="region" aria-label="${esc(label)}" tabindex="0"><table><thead><tr>` +
      `${head.map((cell) => `<th scope="col">${cell}</th>`).join("")}</tr></thead><tbody>${rows.join("")}</tbody></table></div>`;

/** A schema in words: a sentence, and a table where it has fields. */
function schemaView(document: Json, written: Json, own: string, label: string): string {
  const name = refName(written);
  if (name === own) return `<p>One ${esc(own)} record; see its fields above.</p>`;
  const schema = deref(document, written);
  if (schema.type === "array" && refName(object(schema.items)) === own) {
    return `<p>A list of ${esc(own)} records; see their fields above.</p>`;
  }
  const rows = fieldRows(document, schema, own);
  return (
    prose(schema.description) +
    (rows.length > 0 ? table(label, ["Field", "Type", "Required", "Notes"], rows) : `<p>${esc(typeWords(document, schema))}</p>`)
  );
}

const pretty = (value: unknown): string => JSON.stringify(value, null, 2);

const example = (value: unknown, label: string): string =>
  value === undefined ? "" : `<p class="label">Example</p><pre tabindex="0" aria-label="${esc(label)}">${esc(pretty(value))}</pre>`;

/** What each problem code means, for those the document names. */
const CODES: Record<string, string> = {
  FORBIDDEN: "The caller may not do this.",
  GUARD_FAILED: "A condition of the model does not hold for this record.",
  GUARD_UNSUPPORTED: "The server cannot evaluate the condition, so it refuses.",
  IDEMPOTENCY_CONFLICT: "This Idempotency-Key was used with a different request.",
  IDEMPOTENCY_IN_PROGRESS: "The first request with this Idempotency-Key has not finished.",
  INPUT_INVALID: "A value is missing or not valid; `errors` names each.",
  INVALID_BODY: "The body is not a JSON object.",
  INVALID_JSON: "The body is not valid JSON.",
  INVALID_STATE_TRANSITION: "The record is not in a state this can run from.",
  NOT_FOUND: "There is no such record.",
  NOT_UNIQUE: "Another record holds a value that must be unique.",
  PAYLOAD_TOO_LARGE: "The body is too large.",
  PERMISSION_DENIED: "The caller has no role that allows this.",
  QUERY_INVALID: "The query could not be run as asked.",
  REFERENCE_IN_USE: "Other records still refer to this one.",
  REFERENCE_NOT_FOUND: "A referred record does not exist.",
  TENANT_REQUIRED: "The request names no tenant.",
  UNKNOWN_FIELD: "The entity has no such field.",
  VERSION_CONFLICT: "The record changed since the version that was sent.",
};

interface Operation {
  id: string;
  method: string;
  path: string;
  tag: string;
  operation: Json;
  parameters: Json[];
}

function operationsOf(document: Json): Operation[] {
  return Object.entries(object(document.paths)).flatMap(([path, value]) => {
    const item = object(value);
    return METHODS.filter((method) => item[method]).map((method) => {
      const operation = object(item[method]);
      return {
        id: String(operation.operationId ?? `${method} ${path}`),
        method: method.toUpperCase(),
        path,
        tag: String(array(operation.tags)[0] ?? "other"),
        operation,
        parameters: [...array(item.parameters), ...array(operation.parameters)].map((parameter) => deref(document, parameter)),
      };
    });
  });
}

/** Nothing where the document does not say: an operation without the key is not thereby open. */
function accessBadge(access: Json): string {
  if (access.access === "none") return "Nobody may call";
  if (access.access === "open") return "Open to every caller";
  if (access.access !== "roles") return "";
  const roles = [...array(access.roles), ...array(access.conditionalRoles).map((role) => `${String(role)} (conditional)`)];
  const also = array(access.alsoRequiresOneOf);
  return `Roles: ${roles.join(", ")}${also.length > 0 ? `; and one of: ${also.join(", ")}` : ""}`;
}

function answers(document: Json, { operation, tag, id }: Operation): string {
  return Object.entries(object(operation.responses))
    .map(([status, value]) => {
      const written = object(value);
      const response = deref(document, value);
      const label = `${id} answer ${status}`;
      if (Number(status) >= 400) {
        const said = String(written.description ?? "");
        // The entity routes list codes there; the others say it in a sentence.
        if (!/^[A-Z_]+(, [A-Z_]+)*$/.test(said)) return `<h4>${esc(status)} problem</h4>${prose(said)}`;
        const codes = said.split(", ").map((code) =>
          `<li><code>${esc(code)}</code>${Object.hasOwn(CODES, code) ? ` ${inline(CODES[code])}` : ""}</li>`);
        return `<h4>${esc(status)} problem</h4><ul>${codes.join("")}</ul>`;
      }
      const headers = Object.entries(object(response.headers)).map(([name, header]) =>
        `<li><code>${esc(name)}</code> ${inline(deref(document, header).description)}</li>`);
      const content = Object.entries(object(response.content))
        .map(([type, media]) => {
          const body = object(media);
          return `<p class="label">${esc(type)}</p>` +
            (type === "text/event-stream" ? "<p>A stream of events.</p>" : schemaView(document, object(body.schema), tag, label)) +
            example(body.example, `${label} example`);
        })
        .join("");
      return `<h4>${esc(status)} ${inline(response.description)}</h4>` +
        (headers.length > 0 ? `<ul>${headers.join("")}</ul>` : "") + content;
    })
    .join("");
}

/** Headers the fields at the top of the page send, so a form does not ask for them again. */
function actorHeaders(document: Json, operations: Operation[]): { name: string; description: string }[] {
  const found = new Map<string, string>();
  for (const value of Object.values(object(object(document.components).securitySchemes))) {
    const scheme = object(value);
    const name = scheme.type === "apiKey" && scheme.in === "header" ? String(scheme.name) : scheme.type === "http" ? "Authorization" : undefined;
    if (name) found.set(name, String(scheme.description ?? ""));
  }
  const tenant = operations.flatMap((entry) => entry.parameters).find((parameter) => parameter.name === "X-Tenant-Id");
  if (tenant) found.set("X-Tenant-Id", String(tenant.description ?? ""));
  return [...found].map(([name, description]) => ({ name, description }));
}

function tryForm(entry: Operation, actorNames: ReadonlySet<string>): string {
  const { id, method, path, operation, parameters } = entry;
  const stream = Object.values(object(operation.responses)).some((response) => "text/event-stream" in object(object(response).content));
  const inputs = parameters
    .filter((parameter) => !(parameter.in === "header" && actorNames.has(String(parameter.name))))
    .map((parameter, index) => {
      const field = `${id}-p${index}`;
      const fixed = array(object(parameter.schema).enum);
      const value = parameter.name === "Accept" && fixed.length === 1 ? ` value="${esc(fixed[0])}"` : "";
      return `<div class="input"><label for="${esc(field)}"><code>${esc(parameter.name)}</code> <span>${esc(parameter.in)}</span></label>` +
        `<input id="${esc(field)}" data-in="${esc(parameter.in)}" data-name="${esc(parameter.name)}"${value}` +
        `${parameter.example !== undefined ? ` placeholder="${esc(parameter.example)}"` : ""} autocomplete="off" spellcheck="false"></div>`;
    });
  const [type, media] = Object.entries(object(object(operation.requestBody).content))[0] ?? [];
  const body = type
    ? `<div class="input wide"><label for="${esc(id)}-body">Body <span>${esc(type)}</span></label>` +
      `<textarea id="${esc(id)}-body" data-body data-type="${esc(type)}" rows="8" spellcheck="false">` +
      // The parser drops the first newline of a textarea.
      `\n${esc(pretty(object(media).example ?? {}))}</textarea></div>`
    : "";
  return `<h3>${stream ? "Call it" : "Try it"}</h3><form data-method="${esc(method)}" data-path="${esc(path)}">` +
    `<div class="inputs">${inputs.join("")}${body}</div>` +
    (stream ? "" : `<button type="submit">Send ${esc(method)}</button>`) +
    `<p class="label">curl</p><pre data-curl tabindex="0" aria-label="${esc(id)} curl command"></pre>` +
    `<button type="button" data-copy>Copy curl command</button>` +
    `<output aria-live="polite"><pre data-answer tabindex="0" hidden></pre></output></form>`;
}

function operationView(document: Json, entry: Operation, actorNames: ReadonlySet<string>): string {
  const { id, method, path, operation, parameters, tag } = entry;
  const [type, media] = Object.entries(object(object(operation.requestBody).content))[0] ?? [];
  const rows = parameters.map((parameter) => {
    const schema = object(parameter.schema);
    return `<tr><th scope="row"><code>${esc(parameter.name)}</code></th><td>${esc(parameter.in)}</td>` +
      `<td>${esc(typeWords(document, schema))}</td><td>${parameter.required ? "yes" : "no"}</td>` +
      `<td>${joined([inline(parameter.description), notes(schema)])}</td></tr>`;
  });
  const request = type
    ? `<h3>Request body</h3><p class="label">${Object.keys(object(object(operation.requestBody).content)).map(esc).join(" or ")}</p>` +
      schemaView(document, object(object(media).schema), tag, `${id} request body`) + example(object(media).example, `${id} request example`)
    : "";
  const badge = accessBadge(object(operation["x-kerangka-access"]));
  return `<details id="${esc(id)}" class="operation" data-search="${esc(searchText(entry))}">` +
    `<summary><span class="method">${esc(method)}</span> <code>${esc(path)}</code> <span>${esc(operation.summary ?? "")}</span></summary>` +
    `<div class="body">${badge ? `<p class="access">${esc(badge)}</p>` : ""}` +
    prose(operation.description) +
    (rows.length > 0 ? `<h3>Parameters and headers</h3>${table(`${id} parameters`, ["Name", "In", "Type", "Required", "Notes"], rows)}` : "") +
    request +
    `<h3>Answers</h3>${answers(document, entry)}` +
    tryForm(entry, actorNames) +
    `</div></details>`;
}

const searchText = ({ method, path, tag, id, operation }: Operation): string =>
  `${method} ${path} ${tag} ${id} ${String(operation.summary ?? "")}`.toLowerCase();

const STYLE = `
:root{color-scheme:light dark;--bg:#f7f6f3;--surface:#fff;--sunken:#efece6;--text:#1c1b19;--muted:#55514a;--line:#d3cdc1;--accent:#0a5f56;--on-accent:#fff}
@media (prefers-color-scheme:dark){:root{--bg:#161614;--surface:#1f1f1c;--sunken:#2a2a26;--text:#ece9e2;--muted:#b7b2a7;--line:#44423c;--accent:#62c9ba;--on-accent:#0d1f1c}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;overflow-wrap:anywhere}
a{color:var(--accent)}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
.skip{position:absolute;left:-999em}
.skip:focus{left:8px;top:8px;background:var(--surface);padding:8px;z-index:1}
header{padding:20px 24px;border-bottom:1px solid var(--line)}
h1{margin:0;font-size:1.5rem}h2{margin:32px 0 12px;font-size:1.25rem}h3{margin:20px 0 8px;font-size:1rem}h4{margin:14px 0 4px;font-size:.95rem}
code,pre,input,textarea{font-family:ui-monospace,"SF Mono",Menlo,Consolas,monospace;font-size:.9em}
.layout{display:grid;grid-template-columns:280px minmax(0,1fr);gap:24px;padding:0 24px 48px}
nav{position:sticky;top:0;align-self:start;max-height:100vh;overflow:auto;margin:0 -6px;padding:16px 6px}
nav ul{list-style:none;margin:0 0 12px;padding:0}
nav a{display:block;padding:3px 0;text-decoration:none}
input,textarea{width:100%;padding:8px;border:1px solid var(--muted);border-radius:6px;background:var(--surface);color:var(--text)}
label{display:block;font-weight:600}
label span,.label,.muted{color:var(--muted);font-weight:400}
.actor{margin-top:16px;padding:16px;border:1px solid var(--line);border-radius:8px;background:var(--surface)}
.actor h2{margin:0 0 8px;font-size:1rem}
.inputs{display:grid;grid-template-columns:repeat(auto-fill,minmax(220px,1fr));gap:12px;margin-bottom:12px}
.wide{grid-column:1/-1}
details{border:1px solid var(--line);border-radius:8px;background:var(--surface);margin-bottom:8px}
summary{cursor:pointer;padding:10px 12px}
details .body{padding:0 12px 16px}
.method{display:inline-block;min-width:4.5em;font-weight:700;color:var(--accent)}
.access{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:2px 10px;background:var(--sunken)}
.scroll{overflow-x:auto}
table{border-collapse:collapse;min-width:100%}
th,td{border-bottom:1px solid var(--line);padding:6px 10px 6px 0;text-align:left;vertical-align:top;overflow-wrap:normal}
th:last-child,td:last-child{min-width:14em}
pre{background:var(--sunken);padding:10px;border-radius:6px;overflow:auto;max-height:24rem;white-space:pre-wrap}
button{padding:8px 14px;border:1px solid var(--accent);border-radius:6px;background:var(--accent);color:var(--on-accent);font:inherit;cursor:pointer}
button[data-copy]{background:transparent;color:var(--accent)}
[hidden]{display:none!important}
@media (max-width:760px){.layout{grid-template-columns:minmax(0,1fr);padding:0 12px 32px}nav{position:static;max-height:16rem;border-bottom:1px solid var(--line)}header{padding:16px 12px}}
`;

/** Exported so a test can run it against a stand-in for the page. */
export const API_PAGE_SCRIPT = `
(function () {
  "use strict";
  // Mounted under a base path, the page and the API share it.
  var base = location.pathname.replace(/\\/docs\\/?$/, "");
  var each = function (root, selector, fn) { Array.prototype.forEach.call(root.querySelectorAll(selector), fn); };

  function build(form) {
    var path = form.getAttribute("data-path"), query = [], headers = {}, body;
    each(document, "[data-actor]", function (input) {
      if (input.value) headers[input.getAttribute("data-actor")] = input.value;
    });
    each(form, "[data-in]", function (input) {
      var name = input.getAttribute("data-name"), where = input.getAttribute("data-in"), value = input.value;
      if (!value) return;
      if (where === "path") path = path.replace("{" + name + "}", encodeURIComponent(value));
      else if (where === "query") query.push(encodeURIComponent(name) + "=" + encodeURIComponent(value));
      else headers[name] = value;
    });
    var area = form.querySelector("[data-body]");
    if (area && area.value.trim()) {
      headers["Content-Type"] = area.getAttribute("data-type");
      body = area.value;
    }
    return { method: form.getAttribute("data-method"), path: path, url: base + path + (query.length ? "?" + query.join("&") : ""), headers: headers, body: body };
  }

  function quote(text) { return "'" + String(text).replace(/'/g, "'\\\\''") + "'"; }

  function curl(request) {
    var parts = ["curl -X " + request.method + " " + quote(location.origin + request.url)];
    Object.keys(request.headers).forEach(function (name) { parts.push("-H " + quote(name + ": " + request.headers[name])); });
    if (request.body) parts.push("--data-raw " + quote(request.body));
    return parts.join(" \\\\\\n  ");
  }

  function refresh(form) { form.querySelector("[data-curl]").textContent = curl(build(form)); }

  function send(form) {
    var request = build(form), answer = form.querySelector("[data-answer]");
    var show = function (text) { answer.hidden = false; answer.textContent = text; };
    if (request.path.indexOf("{") !== -1) return show("Fill in the path parameters first.");
    if (request.method === "DELETE" && !window.confirm("Send DELETE " + request.url + "? This changes data.")) return;
    show("Sending...");
    fetch(request.url, { method: request.method, headers: request.headers, body: request.body })
      .then(function (response) {
        return response.text().then(function (text) {
          var lines = [response.status + " " + response.statusText];
          response.headers.forEach(function (value, name) { lines.push(name + ": " + value); });
          try { text = JSON.stringify(JSON.parse(text), null, 2); } catch (error) { /* not JSON */ }
          show(lines.join("\\n") + "\\n\\n" + text);
        });
      })
      .catch(function (error) { show("The request was not sent: " + error.message); });
  }

  var forms = [];
  each(document, "form[data-path]", function (form) {
    forms.push(form);
    form.addEventListener("submit", function (event) { event.preventDefault(); send(form); });
    form.addEventListener("input", function () { refresh(form); });
    form.querySelector("[data-copy]").addEventListener("click", function (event) {
      var button = event.target, block = form.querySelector("[data-curl]");
      if (navigator.clipboard) navigator.clipboard.writeText(block.textContent).then(function () { button.textContent = "Copied"; });
      else window.getSelection().selectAllChildren(block);
    });
    refresh(form);
  });
  each(document, "[data-actor]", function (input) {
    input.addEventListener("input", function () { forms.forEach(refresh); });
  });

  var search = document.getElementById("search");
  if (search) search.addEventListener("input", function () {
    var words = search.value.toLowerCase().split(/\\s+/), found = 0;
    each(document, "[data-search]", function (node) {
      var text = node.getAttribute("data-search");
      node.hidden = !words.every(function (word) { return text.indexOf(word) !== -1; });
      if (!node.hidden && node.tagName === "DETAILS") found += 1;
    });
    each(document, "[data-group]", function (node) { node.hidden = !node.querySelector("[data-search]:not([hidden])"); });
    document.getElementById("found").textContent =
      !search.value.trim() ? "" : found === 0 ? "No operation matches." : found === 1 ? "1 operation" : found + " operations";
  });

  function reveal() {
    var target = document.getElementById(decodeURIComponent(location.hash.slice(1)));
    if (target && target.tagName === "DETAILS") target.open = true;
  }
  window.addEventListener("hashchange", reveal);
  reveal();
})();
`;

interface Rendered {
  title: string;
  main: string;
}

function renderBody(document: Json): Rendered {
  const info = object(document.info);
  const title = String(info.title ?? "API");
  const operations = operationsOf(document);
  const actors = actorHeaders(document, operations);
  const actorNames = new Set(actors.map((actor) => actor.name));
  const groups = new Map<string, Operation[]>();
  for (const entry of operations) groups.set(entry.tag, [...(groups.get(entry.tag) ?? []), entry]);
  const schemas = object(object(document.components).schemas);

  const nav = [...groups]
    .map(([tag, entries]) =>
      `<div data-group><h2>${esc(tag)}</h2><ul>${entries.map((entry) =>
        `<li data-search="${esc(searchText(entry))}"><a href="#${esc(encodeURIComponent(entry.id))}">` +
        `<span class="method">${esc(entry.method)}</span> <code>${esc(entry.path)}</code></a></li>`).join("")}</ul></div>`)
    .join("");

  const sections = [...groups]
    .map(([tag, entries]) => {
      const record = Object.hasOwn(schemas, tag) ? fieldRows(document, object(schemas[tag]), tag) : [];
      return `<section data-group aria-label="${esc(tag)}"><h2>${esc(tag)}</h2>` +
        (record.length > 0
          ? `<details><summary>Fields of ${esc(tag)}</summary><div class="body">` +
            `${table(`${tag} fields`, ["Field", "Type", "Always present", "Notes"], record)}</div></details>`
          : "") +
        entries.map((entry) => operationView(document, entry, actorNames)).join("") +
        `</section>`;
    })
    .join("");

  const actorFields = actors
    .map(({ name }, index) =>
      `<div class="input"><label for="actor-${index}"><code>${esc(name)}</code></label>` +
      `<input id="actor-${index}" data-actor="${esc(name)}" autocomplete="off" spellcheck="false"></div>`)
    .join("");

  const main =
    `<a class="skip" href="#content">Skip to the operations</a>` +
    `<header><h1>${esc(title)}</h1><p class="muted">API reference, version ${esc(info.version ?? "")}. ` +
    `<a href="openapi.json">OpenAPI document</a></p>${prose(info.description)}` +
    `<noscript><p>Scripts are off: the reference can be read, and requests cannot be sent from this page.</p></noscript>` +
    `<div class="actor"><h2>Who is calling</h2>` +
    `<p>These headers say who the caller is, and the application believes them as written. In production a trusted proxy ` +
    `or host sets them from its own authentication and removes what a client sent. Fill them in here only to try the API ` +
    `where the server accepts them from you.</p>` +
    `<div class="inputs">${actorFields}</div>` +
    actors.map(({ name, description }) => `<p class="muted"><code>${esc(name)}</code> ${inline(description)}</p>`).join("") +
    `</div></header>` +
    `<div class="layout"><nav aria-label="Operations"><label for="search">Search operations</label>` +
    `<input id="search" type="search" autocomplete="off"><output id="found" for="search" class="muted"></output>${nav}</nav>` +
    `<main id="content" tabindex="-1">${sections}</main></div>`;

  return { title, main };
}

function newNonce(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes));
}

/**
 * The page of one document. The document is written out once, at the first call; each call
 * answers with a nonce of its own.
 */
export function createApiPage(document: Record<string, unknown>): () => ApiPage {
  let rendered: Rendered | undefined;
  return () => {
    rendered ??= renderBody(document);
    const nonce = newNonce();
    return {
      html:
        `<!DOCTYPE html>\n<html lang="en"><head><meta charset="utf-8">` +
        `<meta name="viewport" content="width=device-width, initial-scale=1">` +
        `<title>${esc(rendered.title)}: API reference</title><style nonce="${nonce}">${STYLE}</style></head>` +
        `<body>${rendered.main}<script nonce="${nonce}">${API_PAGE_SCRIPT}</script></body></html>\n`,
      contentSecurityPolicy:
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; ` +
        `base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    };
  };
}
