import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import markUrl from "./mark.svg";
import { AlertIcon, ApiIcon, BoltIcon, ShieldIcon, CloseIcon, DatabaseIcon, ExportIcon, ImportIcon, MapIcon, RedoIcon, SaveIcon, ScreenIcon, UndoIcon } from "./icons";
import { readEndpoints } from "./model/endpoints";
import { buildErd } from "./model/erd";
import { readModel } from "./model/source";
import { downloadBundle } from "./model/transfer";
import { useLayout } from "./useLayout";
import { useProject, type Notice, type Project } from "./useProject";
import { LazyView } from "./lazy-part";
import { DiagnosticList, Tag } from "./ui";
import { FIRST_CANVAS, canvases, type CanvasFocus } from "./views/canvases";
import type { Canvas, Workspace } from "./views/workspace";

type Tab = Canvas;

const TABS: Array<{ id: Tab; label: string; icon: typeof MapIcon }> = [
  { id: "map", label: "Map", icon: MapIcon },
  { id: "data", label: "Data", icon: DatabaseIcon },
  { id: "api", label: "API flow", icon: ApiIcon },
  { id: "frontend", label: "Frontend", icon: ScreenIcon },
  { id: "automations", label: "Automations", icon: BoltIcon },
  { id: "access", label: "Access", icon: ShieldIcon },
];

// Fetch the first canvas beside the project instead of after it. A failure is shown, with a
// way to try again, when the canvas itself is.
canvases[FIRST_CANVAS].load().catch(() => undefined);

export function App() {
  const project = useProject();
  if (!project.token) return <AccessGate onOpen={project.setToken} />;
  if (!project.response) {
    return (
      <main className="gate">
        <img src={markUrl} alt="" width={40} height={40} />
        {project.loadError ? (
          <div role="alert" className="gate-card">
            <h1>Studio could not open this project</h1>
            <p>{project.loadError}</p>
            <button type="button" className="button primary" onClick={project.reload}>
              Try again
            </button>
          </div>
        ) : (
          <p className="muted" role="status">
            Opening the project
          </p>
        )}
      </main>
    );
  }
  return <Studio project={project} />;
}

function AccessGate({ onOpen }: { onOpen: (token: string) => void }) {
  const [value, setValue] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) onOpen(value.trim());
  };
  return (
    <main className="gate">
      <img src={markUrl} alt="" width={40} height={40} />
      <form className="gate-card" aria-label="Studio access" onSubmit={submit}>
        <h1>Access needed</h1>
        <p>
          Open Studio from the link the <code>kerangka studio</code> command prints. That link carries the access token for
          this session.
        </p>
        <label htmlFor="studio-token">Access token</label>
        <input id="studio-token" type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} />
        <button type="submit" className="button primary" disabled={!value.trim()}>
          Open project
        </button>
      </form>
    </main>
  );
}

function Studio({ project }: { project: Project }) {
  const response = project.response!;
  const layout = useLayout(project.token, project.writable);
  const [tab, setTab] = useState<Tab>(FIRST_CANVAS);
  const [focus, setFocus] = useState<CanvasFocus>({});
  const [problemsOpen, setProblemsOpen] = useState(false);
  const bundleInput = useRef<HTMLInputElement>(null);

  const entry = response.bundle.entry;
  const source = response.bundle.sources[entry];
  const inspection = response.inspection;
  const model = useMemo(() => readModel(source, inspection), [source, inspection]);
  const endpoints = useMemo(() => readEndpoints(inspection?.outputs.openapi ?? ""), [inspection]);
  const erd = useMemo(() => buildErd(model, inspection?.outputs.postgres ?? ""), [model, inspection]);
  const diagnostics = [...response.diagnostics, ...project.saveProblems];
  const errors = diagnostics.filter((item) => item.severity === "error").length;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target && (target.closest("input, textarea, select, [contenteditable='true']") !== null)) return;
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) return;
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey && project.canUndo) {
        event.preventDefault();
        project.undo();
      } else if ((key === "z" && event.shiftKey) || key === "y") {
        if (project.canRedo) {
          event.preventDefault();
          project.redo();
        }
      } else if (key === "s" && project.writable && project.pending > 0) {
        event.preventDefault();
        void project.save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [project]);

  const workspace: Workspace = {
    token: project.token,
    entry,
    revision: response.bundle.revision,
    sourceText: source?.text ?? "",
    sources: response.bundle.sources,
    model,
    inspection,
    endpoints,
    erd,
    busy: project.busy,
    canEdit: model.editable,
    writable: project.writable,
    apply: project.apply,
    preview: project.preview,
    layout,
    open: (next, target) => {
      setFocus(target);
      setTab(next);
    },
  };

  return (
    <div className="studio">
      <header className="topbar">
        <div className="brand">
          <img src={markUrl} alt="" width={26} height={26} />
          <div className="brand-text">
            <span className="brand-name">Kerangka Studio</span>
            <span className="brand-project" title={entry}>
              {inspection?.title || inspection?.app || entry}
            </span>
          </div>
        </div>
        <nav className="tabs" aria-label="Canvases">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              className="tab"
              aria-pressed={tab === item.id}
              onClick={() => setTab(item.id)}
            >
              <item.icon />
              <span>{item.label}</span>
            </button>
          ))}
        </nav>
        <div className="actions" role="toolbar" aria-label="Draft">
          <span className="host">{project.writable ? <Tag tone="teal">WRITABLE</Tag> : <Tag>READ-ONLY</Tag>}</span>
          {!model.editable ? (
            <span className="host">
              <Tag tone="orange">SOURCE-ONLY</Tag>
            </span>
          ) : null}
          <span className="pending" aria-live="polite">
            {project.pending > 0 ? `${project.pending} unsaved change${project.pending === 1 ? "" : "s"}` : "Saved"}
          </span>
          <button
            type="button"
            className="icon-button"
            aria-label="Undo"
            title={project.undoLabel ? `Undo ${project.undoLabel}` : "Undo"}
            disabled={!project.canUndo || project.busy}
            onClick={project.undo}
          >
            <UndoIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Redo"
            title={project.redoLabel ? `Redo ${project.redoLabel}` : "Redo"}
            disabled={!project.canRedo || project.busy}
            onClick={project.redo}
          >
            <RedoIcon />
          </button>
          <button
            type="button"
            className="icon-button"
            aria-label="Import bundle"
            title="Import a bundle as an unsaved change"
            disabled={project.busy}
            onClick={() => bundleInput.current?.click()}
          >
            <ImportIcon />
          </button>
          <input
            ref={bundleInput}
            type="file"
            accept=".json,application/json"
            hidden
            onChange={(event) => {
              const file = event.target.files?.[0];
              // Cleared, or choosing the same file again would not be a change.
              event.target.value = "";
              if (file) void project.importBundle(file);
            }}
          />
          <button
            type="button"
            className="icon-button"
            aria-label="Export bundle"
            title="Download the open files as one bundle, unsaved changes included"
            onClick={() => downloadBundle(response.bundle)}
          >
            <ExportIcon />
          </button>
          <button
            type="button"
            className={`button problems ${errors ? "has-errors" : ""}`}
            aria-expanded={problemsOpen}
            aria-controls="problems"
            onClick={() => setProblemsOpen((value) => !value)}
          >
            <AlertIcon />
            <span>{errors ? `${errors} problem${errors === 1 ? "" : "s"}` : "No problems"}</span>
          </button>
          <button
            type="button"
            className="button primary"
            disabled={!project.writable || project.pending === 0 || project.busy}
            title={project.writable ? "Write the draft to disk" : "This session is read-only. Start Studio with --studio-writable to save."}
            onClick={() => void project.save()}
          >
            <SaveIcon />
            <span>Save</span>
          </button>
        </div>
      </header>

      {project.notice ? <NoticeBar project={project} notice={project.notice} /> : null}

      {project.conflict ? <ConflictPanel project={project} /> : null}

      <div className="body">
        <main className="canvas-area">
          <LazyView part={canvases[tab]} name={`${TABS.find((item) => item.id === tab)!.label} canvas`}>
            {(View) => <View workspace={workspace} focus={focus} />}
          </LazyView>
        </main>
        {problemsOpen ? (
          <aside id="problems" className="problems-panel" aria-label="Problems">
            <header className="panel-header">
              <div className="panel-heading">
                <p className="eyebrow">Compiler</p>
                <h2>Problems</h2>
              </div>
              <button type="button" className="icon-button" aria-label="Close problems" onClick={() => setProblemsOpen(false)}>
                <CloseIcon />
              </button>
            </header>
            <DiagnosticList diagnostics={diagnostics} />
          </aside>
        ) : null}
      </div>
    </div>
  );
}

function NoticeBar({ project, notice }: { project: Project; notice: NonNullable<Notice> }) {
  const [question, setQuestion] = useState<"closed" | "open" | "declined">("closed");
  // The draft exists only in this page, so a reload that would discard it asks first.
  const asking = notice.reload && question === "open" && project.pending > 0;
  return (
    <div className={`notice notice-${notice.tone}`} role={notice.tone === "error" ? "alert" : "status"}>
      <span>{notice.text}</span>
      {notice.reload && !asking ? (
        <button
          type="button"
          className="button"
          autoFocus={question === "declined"}
          onClick={() => (project.pending > 0 ? setQuestion("open") : project.reload())}
        >
          Reload
        </button>
      ) : null}
      <button type="button" className="icon-button" aria-label="Dismiss" onClick={project.dismissNotice}>
        <CloseIcon />
      </button>
      {asking ? (
        <div className="notice-question" role="group" aria-label="Discard the draft?">
          <p>
            Reloading discards {project.pending} unsaved change{project.pending === 1 ? "" : "s"}.
            {project.writable ? " Save instead to compare the draft with the file on disk." : ""}
          </p>
          <button type="button" className="button" autoFocus onClick={() => setQuestion("declined")}>
            Keep my draft
          </button>
          <button type="button" className="button" onClick={project.reload}>
            Discard and reload
          </button>
        </div>
      ) : null}
    </div>
  );
}

function ConflictPanel({ project }: { project: Project }) {
  const conflict = project.conflict!;
  const paths = Object.keys(conflict.theirs).length ? Object.keys(conflict.theirs) : Object.keys(conflict.mine);
  return (
    <section className="conflict" role="alertdialog" aria-labelledby="conflict-title" aria-describedby="conflict-text">
      <div className="conflict-head">
        <AlertIcon />
        <div>
          <h2 id="conflict-title">Revision conflict</h2>
          <p id="conflict-text">The file changed on disk after this draft started. Nothing was written. Pick the version to keep.</p>
        </div>
      </div>
      {paths.map((path) => (
        <div className="conflict-columns" key={path}>
          <figure>
            <figcaption>Your draft: {path}</figcaption>
            <pre tabIndex={0}>{conflict.mine[path]?.text ?? "(not in the draft)"}</pre>
          </figure>
          <figure>
            <figcaption>File on disk: {path}</figcaption>
            <pre tabIndex={0}>{conflict.theirs[path]?.text ?? "(unchanged)"}</pre>
          </figure>
        </div>
      ))}
      <div className="conflict-actions">
        <button type="button" className="button" onClick={project.keepDisk}>
          Keep the file on disk
        </button>
        <button type="button" className="button primary" onClick={project.keepMine}>
          Keep my draft
        </button>
      </div>
    </section>
  );
}
