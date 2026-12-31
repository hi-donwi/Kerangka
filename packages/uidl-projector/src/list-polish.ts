/** What a generated list asks of the list recipe beyond its columns' names. */

import type { FieldDefinition, KIRDocument } from "@kerangka/compiler";
import type { FieldMeta, ListFilter, ListPageMeta } from "uidl-runtime/recipes";
import { both, humanize, inSentence } from "./labels.js";

type Entity = KIRDocument["entities"][string];

/** A decimal with two places prints with digit grouping; no currency is set, so no symbol. */
export function isAmount(field: FieldDefinition | undefined): boolean {
  return field?.type === "decimal" && field.scale === 2;
}

/**
 * Groups the digits of a decimal that is no amount, and keeps every fraction digit. A runtime
 * without this format prints the stored digits as they are.
 */
export const GROUPED_DECIMAL = "decimal" as NonNullable<FieldMeta["format"]>;

export function asColumn(meta: FieldMeta, field: FieldDefinition | undefined, lang: "id" | "en"): FieldMeta {
  if (isAmount(field)) return { ...meta, format: "currency" };
  if (field?.type === "decimal") return { ...meta, format: GROUPED_DECIMAL };
  // A list cell prints the label of a stored value; without these a boolean prints "True" or "False".
  return meta.widget === "Checkbox" ? { ...meta, options: booleanLabels(lang) } : meta;
}

function booleanLabels(lang: "id" | "en") {
  const [yes, no] = lang === "id" ? ["Ya", "Tidak"] : ["Yes", "No"];
  return [
    { value: "true", label: yes! },
    { value: "false", label: no! },
  ];
}

/** The field a list prints as a status badge: the workflow's, else an enum called `status`. */
export function statusFieldOf(entity: Entity): string | undefined {
  if (entity.workflow) return entity.workflow.field ?? "status";
  return entity.fields.status?.type === "enum" ? "status" : undefined;
}

/**
 * The order of the columns a model does not declare: what names the record first, then the
 * fields in model order without long text, then the status.
 */
export function defaultColumnOrder(entity: Entity, keys: string[], naming: string): string[] {
  const status = statusFieldOf(entity);
  const rest = keys.filter((key) => key !== naming && key !== status && entity.fields[key]?.type !== "text");
  const first = keys.includes(naming) ? [naming] : [];
  // Four places at most before the status, so it stays among the five columns a list shows.
  const last = status !== undefined && keys.includes(status) ? [status] : [];
  return [...first, ...rest].slice(0, 5 - last.length).concat(last);
}

/** The create button and the empty message name one record, not the view. */
export function listCopy(entityName: string): Pick<ListPageMeta, "createLabel" | "emptyMessage"> {
  const record = inSentence(humanize(entityName));
  return {
    createLabel: { id: `+ Buat ${record}`, en: `+ New ${record}` },
    emptyMessage: {
      id: "Belum ada data untuk ditampilkan. Ubah pencarian, atau tambahkan data baru.",
      en: "Nothing to show. Change the search, or add a new record.",
    },
  };
}

/** The filters of a view that declares none: its status, then its other choice fields, three at most. */
export function defaultFilters(entity: Entity): string[] {
  const status = statusFieldOf(entity);
  const choices = Object.keys(entity.fields).filter((key) => entity.fields[key]!.type === "enum");
  return [...choices.filter((key) => key === status), ...choices.filter((key) => key !== status)].slice(0, 3);
}

/**
 * The declared filters that a list can offer: an enum, by its values. A `withheld` field is none,
 * because the rows that a filter leaves tell its value.
 */
export function listFilters(entity: Entity, declared: unknown, withheld: readonly string[]): { filters?: ListFilter[] } {
  if (!Array.isArray(declared)) return {};
  const filters = declared.flatMap((key: unknown): ListFilter[] => {
    const field = typeof key === "string" ? entity.fields[key] : undefined;
    if (typeof key !== "string" || field?.type !== "enum" || withheld.includes(key)) return [];
    const options = (field.values ?? []).map((value) => ({ value, label: humanize(value) }));
    return [{ field: key, widget: "Select", label: both(humanize(key)), options }];
  });
  return filters.length > 0 ? { filters } : {};
}
