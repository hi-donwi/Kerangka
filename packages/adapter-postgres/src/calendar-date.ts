/**
 * The day a `Date` stands for as the `pg` driver builds one from a `date` column: midnight in the
 * local time of this process. Its UTC form is the day before anywhere east of Greenwich.
 */
export function calendarDate(value: Date): string {
  const two = (part: number) => String(part).padStart(2, "0");
  return `${String(value.getFullYear()).padStart(4, "0")}-${two(value.getMonth() + 1)}-${two(value.getDate())}`;
}
