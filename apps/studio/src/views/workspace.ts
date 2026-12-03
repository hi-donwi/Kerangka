import type { DraftOperation, Inspection } from "../../../../packages/studio-server/src/contracts.js";
import type { Endpoint } from "../model/endpoints";
import type { Erd } from "../model/erd";
import type { Model } from "../model/source";
import type { Layout } from "../useLayout";

export type Canvas = "map" | "data" | "api" | "frontend" | "automations";

/** What every canvas reads from the open project, and the one way it proposes a change. */
export interface Workspace {
  token: string;
  entry: string;
  /** The revision the draft shows; the preview frame labels what it renders with it. */
  revision: string;
  /** The entry source as the draft has it, so a test run sees unsaved edits. */
  sourceText: string;
  model: Model;
  inspection: Inspection | null;
  endpoints: Endpoint[];
  erd: Erd;
  busy: boolean;
  /** False for a source-only (YAML) model: the canvases show it but do not propose edits. */
  canEdit: boolean;
  apply: (label: string, operations: DraftOperation[]) => Promise<boolean>;
  layout: Layout;
  open: (tab: Canvas, target: { entity?: string; endpoint?: string; screen?: string }) => void;
}
