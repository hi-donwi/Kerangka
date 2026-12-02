import type { ReactNode } from "react";
import type { StudioDiagnostic } from "../../../packages/studio-server/src/contracts.js";
import type { Endpoint } from "./model/endpoints";

export function MethodBadge({ method }: { method: string }) {
  return <span className={`method method-${method.toLowerCase()}`}>{method}</span>;
}

export function Tag({ children, tone = "plain" }: { children: ReactNode; tone?: "plain" | "teal" | "orange" | "purple" | "red" | "blue" }) {
  return <span className={`tag tag-${tone}`}>{children}</span>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <p className="empty-title">{title}</p>
      {children ? <div className="empty-body">{children}</div> : null}
    </div>
  );
}

export function PanelHeader({ eyebrow, title, children }: { eyebrow?: string; title: string; children?: ReactNode }) {
  return (
    <header className="panel-header">
      <div className="panel-heading">
        {eyebrow ? <p className="eyebrow">{eyebrow}</p> : null}
        <h2>{title}</h2>
      </div>
      {children ? <div className="panel-actions">{children}</div> : null}
    </header>
  );
}

export function severityTag(severity: StudioDiagnostic["severity"]) {
  if (severity === "error") return <Tag tone="red">ERROR</Tag>;
  if (severity === "warning") return <Tag tone="orange">WARN</Tag>;
  return <Tag tone="blue">INFO</Tag>;
}

export function DiagnosticList({ diagnostics }: { diagnostics: readonly StudioDiagnostic[] }) {
  if (!diagnostics.length) return <Empty title="No problems">The model compiles cleanly.</Empty>;
  return (
    <ul className="diagnostics">
      {diagnostics.map((item, index) => (
        <li key={`${item.code}-${index}`} className={`diagnostic diagnostic-${item.severity}`}>
          <div className="diagnostic-head">
            {severityTag(item.severity)}
            <code>{item.code}</code>
          </div>
          <p>{item.message}</p>
          {item.hint ? <p className="hint">{item.hint}</p> : null}
          <p className="where">
            {item.source}
            {item.path ? ` ${item.path}` : ""}
            {item.line ? `:${item.line}${item.column ? `:${item.column}` : ""}` : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

export function endpointLabel(endpoint: Endpoint): string {
  return `${endpoint.method} ${endpoint.path}`;
}

export function count(value: number, noun: string, plural = `${noun}s`): string {
  return `${value} ${value === 1 ? noun : plural}`;
}
