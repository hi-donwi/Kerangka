/** What a generated form asks of the form recipe beyond its fields' names. */

import type { KIRDocument } from "@kerangka/compiler";
import type { FieldMeta, LocalizedText } from "uidl-runtime/recipes";
import { humanize } from "./labels.js";

type Entity = KIRDocument["entities"][string];
type Workflow = NonNullable<Entity["workflow"]>;

/** The server moves the workflow's state by a transition only, so a form shows it and no more. */
export function withFixedState(field: FieldMeta, entity: Entity): FieldMeta {
  const state = entity.workflow ? (entity.workflow.field ?? "status") : undefined;
  return field.key === state ? { ...field, readOnly: true } : field;
}

/** The order the view lists its actions in; an action it does not list follows, in model order. */
export function inViewOrder<T extends { name: string }>(items: T[], declared: unknown): T[] {
  if (!Array.isArray(declared)) return items;
  const at = (item: T) => {
    const index = declared.indexOf(item.name);
    return index < 0 ? declared.length : index;
  };
  return [...items].sort((a, b) => at(a) - at(b));
}

/** A step into a state that no step leaves cannot be undone, so its button asks first. */
export function finalStep(to: string, workflow: Workflow): { confirm?: LocalizedText } {
  const leaves = Object.values(workflow.transitions ?? {}).some(({ from }) => [from].flat().includes(to));
  if (leaves) return {};
  const state = humanize(to);
  return {
    confirm: {
      id: `Langkah ini tidak bisa dibatalkan. Status akhirnya "${state}".`,
      en: `This cannot be undone. The final status is "${state}".`,
    },
  };
}
