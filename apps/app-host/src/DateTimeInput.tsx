/**
 * The input of a `datetime` field. A record holds the field as a UTC instant
 * (`2026-12-06T04:50:10.000Z`), which a native `datetime-local` input cannot show: it reads and
 * writes a local time with no zone. This converts both ways, so the person picks a time on their
 * own clock and the record keeps the instant. The projector wraps the field's text box in a
 * `custom` node named `DateTimeInput`; a host without this component shows that text box instead.
 */

import type { ChangeEvent } from "react";

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;
const LOCAL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** A stored UTC instant as the local `YYYY-MM-DDTHH:MM` a `datetime-local` input shows, or blank when it is not one. */
export function toLocalInput(value: unknown): string {
  if (typeof value !== "string" || !INSTANT.test(value)) return "";
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) return "";
  const two = (n: number) => String(n).padStart(2, "0");
  const day = `${String(at.getFullYear()).padStart(4, "0")}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
  const clock = `${two(at.getHours())}:${two(at.getMinutes())}`;
  return at.getSeconds() === 0 ? `${day}T${clock}` : `${day}T${clock}:${two(at.getSeconds())}`;
}

/** What the person picked, read as a local time, as the UTC instant to store; `undefined` when it is not a time. */
export function fromLocalInput(text: string): string | undefined {
  const match = LOCAL.exec(text);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second] = match;
  // `new Date(year, ...)` reads a year below 100 as 19xx, so the year is set apart.
  const at = new Date(2000, 0, 1, 0, 0, 0, 0);
  at.setFullYear(Number(year), Number(month) - 1, Number(day));
  at.setHours(Number(hour), Number(minute), Number(second ?? 0), 0);
  // `Date` rolls 25:00 or month 13 over into the next day or year; a time that did not survive as typed is no time.
  const kept =
    at.getFullYear() === Number(year) && at.getMonth() === Number(month) - 1 && at.getDate() === Number(day) &&
    at.getHours() === Number(hour) && at.getMinutes() === Number(minute) && at.getSeconds() === Number(second ?? 0);
  return kept ? at.toISOString() : undefined;
}

interface Props {
  id?: string;
  field: string;
  label?: string;
  value?: unknown;
  error?: unknown;
  readOnly?: boolean;
  disabled?: boolean;
  onAction?: (action: unknown) => void;
}

const INPUT_CLASS =
  "w-full rounded bg-transparent text-base text-gray-900 placeholder-gray-500 focus:outline-none dark:text-gray-100 px-2 py-1 focus:bg-gray-100 dark:focus:bg-gray-850";

export function DateTimeInput({ id, field, label, value, error, readOnly, disabled, onAction }: Props) {
  const held = typeof value === "string" ? value : "";
  const shown = toLocalInput(held);
  const problem = typeof error === "string" ? error : "";
  const change = (event: ChangeEvent<HTMLInputElement>) => {
    const next = event.target.value === "" ? "" : fromLocalInput(event.target.value);
    if (next !== undefined) onAction?.({ setState: { path: field, value: next } });
  };
  return (
    <div className="flex flex-col datetime-input" data-field={field}>
      <input
        id={id}
        type="datetime-local"
        className={INPUT_CLASS}
        aria-label={label}
        aria-invalid={problem ? true : undefined}
        value={shown}
        readOnly={readOnly}
        disabled={disabled}
        onChange={change}
      />
      {held !== "" ? (
        <span className="datetime-note">
          {shown === "" ? `Stored as ${held}, which is not a UTC datetime.` : `Stored as ${held}`}
        </span>
      ) : null}
      {problem ? <span className="text-sm text-red-600 dark:text-red-400">{problem}</span> : null}
    </div>
  );
}
