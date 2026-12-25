# Studio Console Design

The console is a set of node canvases in the manner of a workflow editor, not an
application-dashboard template. A top bar holds the canvas switch and the draft toolbar; each
canvas is a graph surface with a details panel beside it. The cards on a canvas are real
model constructs (screens, endpoint groups, tables, request steps), never decoration. There
are no KPI cards, gradients, remote fonts, or marketing headers. The UIDL preview keeps the
runtime's presentation styles in its own frame rather than leaking them into the console.

| Role | Value / rule |
|---|---|
| Ground / surface | `#f4f1ea` / `#ffffff`, with `#efe9df` for sunken and selected rows |
| Text / muted | `#1c1b19` / `#5f5a51` on light surfaces |
| Working colour | Deep teal `#0b6e64` (soft `#d5ebe6`) for selection, primary actions, and tables |
| Attention | Burnt orange `#a34a00` for drafts and warnings; red `#b42318` for errors and refusals |
| Card kinds | Blue `#2456c7` for screens, purple `#6a3fc0` for the API, teal for tables; neutral ink for the session gate and roles on the Frontend canvas. On the Automations canvas: neutral ink for schedules and timers, a dashed neutral edge for events and a solid one for connectors, purple for operations, and teal for policies; orange stays reserved for warnings |
| Border | `#d8d1c4`; focus and selection also use a strong outline and text, never colour alone |
| Type | System sans for navigation and content; system monospace for paths, SQL, ids, and counts |
| Shape | 8px radius on cards and panels, thin dividers, a dotted canvas background |
| Status | Textual badges only: `WRITABLE`, `READ-ONLY`, `ERROR`, `WARN`, `INFO`, `PASS`, `FAIL` |

Declare raw values only as custom properties at the root; components consume them. Text and
accent pairs must meet 4.5:1 for normal text. Icons are inline stroke SVGs with a text label
or an accessible name; there are no emoji, icon fonts, or remote images, because the page's
Content Security Policy loads nothing from another origin.

The Access canvas uses no colour alone: each cell has an icon and the word Yes, No, or If. Its header row and first
column stay in view, entities fold, and one cell takes the Tab key while the arrow keys move between cells.

## Layout

At desktop width each canvas fills the space between the top bar and a 360px details panel.
The API flow canvas adds a 260px endpoint list on its left and a test runner below the
graph. Below 1100px the API flow details panel moves under the graph; below 900px every
canvas stacks its panels below the graph and the endpoint list becomes a bounded scroll
area; below 480px the top bar and the toolbar wrap. There is no page-wide horizontal
overflow at 320px. Long paths wrap rather than truncate, so two action endpoints are never
shown as the same text.

Every card on a canvas is also reachable without the pointer: each canvas has a chip list of
its cards (and the API flow canvas a numbered step list) as plain buttons, and selecting one
opens the same details panel as clicking the card. Canvas controls (zoom and fit) come from
the graph library and keep their accessible names.

## States

Loading, missing access, invalid access, a failed load, a canvas that could not be fetched,
an empty model, a canvas with no cards, a selection with nothing to edit, and a read-only
host each have explicit text. Draft state is always visible in the toolbar: the number of
unsaved changes, undo and redo, the problem count, and a Save control that is disabled
unless the host is writable and a draft exists. Import and export of a bundle sit beside undo and
redo: an import is one more unsaved change, and the message about it counts the files it changed,
added, and left alone. Leaving the page with unsaved changes asks
first, and so does Reload in the message about a file that changed on disk. A reload that fails
says why and keeps the draft. A save that loses to an outside change opens a conflict panel that
shows both versions and makes the author choose; nothing is overwritten silently.
