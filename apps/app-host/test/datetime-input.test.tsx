import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// The conversions read the machine's clock, so the zone is pinned: Jakarta is UTC+7, no DST.
process.env.TZ = "Asia/Jakarta";

const { DateTimeInput, fromLocalInput, toLocalInput } = await import("../src/DateTimeInput.js");
const { EmbeddedRows } = await import("../src/EmbeddedRows.js");

describe("the test clock", () => {
  it("is Jakarta", () => {
    expect(new Date(0).getTimezoneOffset()).toBe(-420);
  });
});

describe("toLocalInput", () => {
  it("shows a stored instant on the local clock, with seconds only when there are some", () => {
    expect(toLocalInput("2026-12-06T04:50:00.000Z")).toBe("2026-12-06T11:50");
    expect(toLocalInput("2026-12-06T04:50:10.000Z")).toBe("2026-12-06T11:50:10");
    expect(toLocalInput("2026-12-06T04:50:10Z")).toBe("2026-12-06T11:50:10");
  });

  it("carries the local day over the UTC one", () => {
    expect(toLocalInput("2026-12-06T20:30:00.000Z")).toBe("2026-12-07T03:30");
  });

  it("shows nothing for a value that is not a UTC instant", () => {
    for (const value of [undefined, null, "", "2026-12-06", "2026-12-06T11:50", "2026-12-06T04:50:10+07:00", "soon", 42]) {
      expect(toLocalInput(value), String(value)).toBe("");
    }
  });
});

describe("fromLocalInput", () => {
  it("reads what was picked as local time and gives the UTC instant", () => {
    expect(fromLocalInput("2026-12-06T11:50")).toBe("2026-12-06T04:50:00.000Z");
    expect(fromLocalInput("2026-12-06T11:50:10")).toBe("2026-12-06T04:50:10.000Z");
    expect(fromLocalInput("2026-12-07T03:30")).toBe("2026-12-06T20:30:00.000Z");
  });

  it("gives back what toLocalInput showed", () => {
    for (const stored of ["2026-12-06T04:50:00.000Z", "2026-12-06T04:50:10.000Z", "2026-01-01T00:00:00.000Z"]) {
      expect(fromLocalInput(toLocalInput(stored))).toBe(stored);
    }
  });

  it("gives nothing for text that is not a time", () => {
    for (const text of ["", "soon", "2026-12-06", "2026-12-06T25:00", "2026-13-06T10:00"]) {
      expect(fromLocalInput(text), text).toBeUndefined();
    }
  });
});

describe("DateTimeInput", () => {
  const render = (props: Record<string, unknown>) => renderToStaticMarkup(<DateTimeInput field="doneAt" label="Done At" {...props} />);

  it("shows the local time of the stored instant, and the instant under it", () => {
    const html = render({ value: "2026-12-06T04:50:10.000Z" });
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain('value="2026-12-06T11:50:10"');
    expect(html).toContain("Stored as 2026-12-06T04:50:10.000Z");
    expect(html).toContain('aria-label="Done At"');
  });

  it("is empty, with no note, when nothing is stored", () => {
    for (const value of [undefined, null, ""]) {
      const html = render({ value });
      expect(html).toContain('value=""');
      expect(html).not.toContain("Stored as");
    }
  });

  it("says so when the stored text is not an instant, and keeps the box empty", () => {
    const html = render({ value: "next friday" });
    expect(html).toContain('value=""');
    expect(html).toContain("Stored as next friday, which is not a UTC datetime.");
  });

  it("shows the server's problem under the box and marks it invalid", () => {
    const html = render({ value: "", error: "Field 'doneAt' must be a UTC datetime" });
    expect(html).toContain("Field &#x27;doneAt&#x27; must be a UTC datetime");
    expect(html).toContain('aria-invalid="true"');
    expect(render({ value: "" })).not.toContain("aria-invalid");
  });

  it("passes read-only and disabled on to the input", () => {
    expect(render({ readOnly: true })).toMatch(/<input[^>]*readOnly/);
    expect(render({ disabled: true })).toMatch(/<input[^>]*disabled/);
  });

  it("writes the picked time as a UTC instant, and a cleared box as blank", () => {
    const onAction = vi.fn();
    const tree = DateTimeInput({ field: "doneAt", value: "", onAction }) as ReactElement<{ children: ReactElement<{ onChange: (e: unknown) => void }>[] }>;
    const input = tree.props.children[0]!;
    input.props.onChange({ target: { value: "2026-12-06T11:50" } });
    input.props.onChange({ target: { value: "" } });
    input.props.onChange({ target: { value: "not a time" } });
    expect(onAction.mock.calls).toEqual([
      [{ setState: { path: "doneAt", value: "2026-12-06T04:50:00.000Z" } }],
      [{ setState: { path: "doneAt", value: "" } }],
    ]);
  });
});

describe("a datetime column of EmbeddedRows", () => {
  const columns = [{ key: "arrivedAt", label: "Arrived At", kind: "datetime" as const }];
  const render = (rows: unknown[]) => renderToStaticMarkup(<EmbeddedRows field="stops" label="Stops" addLabel="Add Stop" columns={columns} value={rows} />);

  it("is a datetime-local input on the local clock, not a date input", () => {
    const html = render([{ arrivedAt: "2026-12-06T04:50:00.000Z" }]);
    expect(html).toContain('type="datetime-local"');
    expect(html).toContain('value="2026-12-06T11:50"');
    expect(html).not.toContain('type="date"');
  });

  it("is empty for a row with no time yet", () => {
    expect(render([{}])).toContain('value=""');
  });
});
