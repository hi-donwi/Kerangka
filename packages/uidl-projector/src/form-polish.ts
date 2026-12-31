/** What a generated form asks of the form recipe beyond its fields' names. */

import type { FieldDefinition, KIRDocument } from "@kerangka/compiler";
import type { FieldMeta, LocalizedText } from "uidl-runtime/recipes";
import { humanize, inSentence } from "./labels.js";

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

/** The model's description of a field is the help under its control. */
export function helpOf(field: FieldDefinition): Pick<FieldMeta, "help"> {
  const text = field.description?.trim();
  return text ? { help: { id: text, en: text } } : {};
}

/** What an empty picker of a reference asks for, in sentence case. */
export function pickerPrompt(label: string): Pick<FieldMeta, "placeholder"> {
  const what = inSentence(label);
  return { placeholder: { id: `Pilih ${what}`, en: `Select ${what}` } };
}

/** The title of a create form names one record, in sentence case: "New purchase order". */
export function createTitle(label: string, lang: "id" | "en"): string {
  return `${lang === "id" ? "Buat" : "New"} ${inSentence(label)}`;
}

type Node = { id?: string; children?: Node[] };

/**
 * Moves the computed fields of a form below its rows editors, since a total is read after the
 * lines it adds up. Used only where the model declares no sections of its own.
 */
export function withTotalsLast<T extends { root: unknown }>(document: T, computed: readonly string[]): T {
  const totals = new Set(computed.map((key) => `row-${key}`));
  const visit = (node: Node): Node => {
    const children = node.children?.map(visit);
    if (!children) return node;
    const rows = children.map((child) => child.id?.startsWith("rows-") ?? false).lastIndexOf(true);
    if (rows < 0) return { ...node, children };
    const moved = children.slice(0, rows).filter((child) => totals.has(child.id ?? ""));
    const rest = children.filter((child) => !moved.includes(child));
    const at = rest.indexOf(children[rows]!) + 1;
    return { ...node, children: [...rest.slice(0, at), ...moved, ...rest.slice(at)] };
  };
  return totals.size > 0 ? { ...document, root: visit(document.root as Node) } : document;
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
