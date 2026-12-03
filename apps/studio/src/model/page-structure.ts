import type { ModelEntity } from "./source";

/**
 * Page structure as the generated recipes read it: a list's columns and a form's sections.
 * These helpers only compute the next value; the canvas sends it as one draft operation, and
 * the host and the compiler decide whether it is accepted.
 */

/** The host's bounds for one form layout (`setFormSections`). */
export const MAX_SECTIONS = 8;
export const MAX_SECTION_FIELDS = 16;

const isList = (type: string) => type === "list";

/** Fields a list can show as columns: every field but a list of values. */
export function columnFields(entity: ModelEntity): string[] {
  return entity.fields.filter((field) => !isList(field.definition.type)).map((field) => field.name);
}

/** The columns a list shows when it declares none: its first five fields after `id`, as the projector picks them. */
export function defaultColumns(entity: ModelEntity): string[] {
  return formFields(entity).slice(0, 5);
}

/** Fields a generated form shows: every field but `id` and lists of values. */
export function formFields(entity: ModelEntity): string[] {
  return entity.fields.filter((field) => field.name !== "id" && !isList(field.definition.type)).map((field) => field.name);
}

/** A related column (`customer.name`) reads through a reference; the generated list does not draw it. */
export const isRelatedColumn = (column: string) => column.includes(".");

export function moveItem<T>(items: readonly T[], index: number, delta: -1 | 1): T[] {
  const target = index + delta;
  if (index < 0 || target < 0 || target >= items.length) return [...items];
  const next = [...items];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

export interface FormLayout {
  sections: string[][];
  titles: string[];
}

/** The key the compiler compares section titles by: case, outer space, and inner runs of space ignored. */
const titleKey = (title: string) => title.trim().toLowerCase().replace(/\s+/g, "-");

function freshTitle(titles: readonly string[], base = "Section"): string {
  const taken = new Set(titles.map(titleKey));
  for (let n = titles.length + 1; ; n += 1) if (!taken.has(titleKey(`${base} ${n}`))) return `${base} ${n}`;
}

/** Drop sections left without a field, with their titles: the host refuses an empty section. */
function compact(layout: FormLayout): FormLayout {
  const keep = layout.sections.map((section) => section.length > 0);
  return {
    sections: layout.sections.filter((_, index) => keep[index]),
    titles: layout.titles.filter((_, index) => keep[index]),
  };
}

/** The form's fields in one section per sixteen, so the first arrangement fits the host's bounds. */
export function arrangeInSections(entity: ModelEntity): FormLayout {
  const fields = formFields(entity).slice(0, MAX_SECTIONS * MAX_SECTION_FIELDS);
  const sections: string[][] = [];
  for (let at = 0; at < fields.length; at += MAX_SECTION_FIELDS) sections.push(fields.slice(at, at + MAX_SECTION_FIELDS));
  return { sections, titles: sections.map((_, index) => (index === 0 ? "Details" : `Details ${index + 1}`)) };
}

/** The section a field is in, or -1 when the form does not show it. */
export function sectionOf(layout: FormLayout, field: string): number {
  return layout.sections.findIndex((section) => section.includes(field));
}

/**
 * Put a field in another section (at its end), in a new section, or off the form. A section
 * the move leaves empty is dropped with its title.
 */
export function placeField(layout: FormLayout, field: string, target: number | "new" | "off"): FormLayout {
  const sections = layout.sections.map((section) => section.filter((name) => name !== field));
  const titles = [...layout.titles];
  if (target === "new") {
    sections.push([field]);
    titles.push(freshTitle(titles));
  } else if (target !== "off") sections[target]?.push(field);
  return compact({ sections, titles });
}

/** Move a field up or down within its section. */
export function shiftField(layout: FormLayout, field: string, delta: -1 | 1): FormLayout {
  const at = sectionOf(layout, field);
  if (at < 0) return layout;
  const sections = layout.sections.map((section, index) => (index === at ? moveItem(section, section.indexOf(field), delta) : [...section]));
  return { sections, titles: [...layout.titles] };
}

/** Rename one section, or say why the title cannot be used. */
export function renameSection(layout: FormLayout, index: number, title: string): FormLayout | string {
  const trimmed = title.trim();
  if (!trimmed) return "A section needs a title.";
  if (trimmed.length > 64) return "A title has at most 64 characters.";
  if (layout.titles.some((other, at) => at !== index && titleKey(other) === titleKey(trimmed)))
    return "Another section already has this title.";
  const titles = [...layout.titles];
  titles[index] = trimmed;
  return { sections: layout.sections.map((section) => [...section]), titles };
}

/** Remove a section and keep its fields: they join the section above it, or the one below for the first. */
export function removeSection(layout: FormLayout, index: number): FormLayout {
  if (layout.sections.length <= 1) return { sections: [], titles: [] };
  const into = index === 0 ? 1 : index - 1;
  const sections = layout.sections.map((section) => [...section]);
  sections[into] = into < index ? [...sections[into]!, ...sections[index]!] : [...sections[index]!, ...sections[into]!];
  sections.splice(index, 1);
  const titles = layout.titles.filter((_, at) => at !== index);
  return { sections, titles };
}
