/** What a generated list asks of the list recipe beyond its columns' names. */

import type { FieldDefinition, KIRDocument } from "@kerangka/compiler";
import type { FieldMeta } from "uidl-runtime/recipes";
import { humanize, inSentence } from "./labels.js";
import { mapNodes, type UiNode } from "./nodes.js";

type Entity = KIRDocument["entities"][string];

/** A decimal with two places prints with digit grouping; no currency is set, so no symbol. */
export function isAmount(field: FieldDefinition | undefined): boolean {
  return field?.type === "decimal" && field.scale === 2;
}

export function asColumn(meta: FieldMeta, field: FieldDefinition | undefined): FieldMeta {
  return isAmount(field) ? { ...meta, format: "currency" } : meta;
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
export function withListCopy<T extends { root: unknown }>(document: T, entityName: string, lang: "id" | "en"): T {
  const record = inSentence(humanize(entityName));
  const create = lang === "id" ? `+ Buat ${record}` : `+ New ${record}`;
  const empty =
    lang === "id"
      ? "Belum ada data untuk ditampilkan. Ubah pencarian, atau tambahkan data baru."
      : "Nothing to show. Change the search, or add a new record.";
  const polish = (node: UiNode): UiNode => {
    if (node.id === "create-new-btn") return { ...node, props: { ...node.props, label: create } };
    // A running number identifies no record, so the column is left out.
    if (node.type === "DataTable") return { ...node, props: { ...node.props, showIndex: false, emptyMessage: empty } };
    return node;
  };
  return { ...document, root: mapNodes(document.root as UiNode, polish) };
}
