import type { DraftOperation, DraftResponse, Inspection, SourceText } from "../../../../packages/studio-server/src/contracts.js";
import type { Endpoint } from "../model/endpoints";
import type { Erd } from "../model/erd";
import type { Model } from "../model/source";
import type { Layout } from "../useLayout";

export type Canvas = "map" | "data" | "api" | "frontend" | "automations" | "access";

/** What every canvas reads from the open project, and the one way it proposes a change. */
export interface Workspace {
  token: string;
  entry: string;
  /** The revision the draft shows; the preview frame labels what it renders with it. */
  revision: string;
  /** The entry source as the draft has it, so a test run sees unsaved edits. */
  sourceText: string;
  /** Every open source as the draft has it, so the places of a name can be listed. */
  sources: Record<string, SourceText>;
  model: Model;
  inspection: Inspection | null;
  endpoints: Endpoint[];
  erd: Erd;
  busy: boolean;
  /** False for a source-only (YAML) model: the canvases show it but do not propose edits. */
  canEdit: boolean;
  /** False where the session cannot save. */
  writable: boolean;
  apply: (label: string, operations: DraftOperation[]) => Promise<boolean>;
  /** What the operations would give, without making them part of the draft. */
  preview: (operations: DraftOperation[]) => Promise<DraftResponse>;
  layout: Layout;
  open: (tab: Canvas, target: { entity?: string; endpoint?: string; screen?: string }) => void;
}
