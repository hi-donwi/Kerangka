import { describe, expect, it } from "vitest";
import { JsonEditError, findPath, insertEntry, parseJson, removeEntry, setValue } from "../src/index.js";

const multiLine = `{
  "entities": {
    "Request": {
      "fields": {
        "title": "string!"
      }
    }
  }
}
`;

const inline = `{
  "entities": {"Request": {"fields": {"title": "string!"}}},
  "views": {"requests": {"list": "Request"}}
}
`;

describe("format-preserving JSON edit", () => {
  it("parses a document and resolves a nested object path", () => {
    const root = parseJson(multiLine);
    const fields = findPath(root, ["entities", "Request", "fields"]);
    expect(fields?.kind).toBe("object");
    expect(findPath(root, ["entities", "Missing"])).toBeUndefined();
  });

  it("rejects text that is not valid JSON", () => {
    expect(() => parseJson("{")).toThrow(JsonEditError);
  });

  it("inserts a key into a multi-line object and leaves every other byte intact", () => {
    const root = parseJson(multiLine);
    const fields = findPath(root, ["entities", "Request", "fields"])!;
    const next = insertEntry(multiLine, fields, "status", '"string"');
    expect(next).toBe(`{
  "entities": {
    "Request": {
      "fields": {
        "title": "string!",
        "status": "string"
      }
    }
  }
}
`);
  });

  it("inserts a key into an inline object with the matching separator", () => {
    const root = parseJson(inline);
    const fields = findPath(root, ["entities", "Request", "fields"])!;
    expect(insertEntry(inline, fields, "status", '"string"')).toBe(`{
  "entities": {"Request": {"fields": {"title": "string!", "status": "string"}}},
  "views": {"requests": {"list": "Request"}}
}
`);
  });

  it("replaces only a value span", () => {
    const text = `{
  "entities": {
    "Request": {
      "fields": {
        "title": "string!",
        "notes": "text"
      }
    }
  }
}
`;
    const root = parseJson(text);
    const notes = findPath(root, ["entities", "Request", "fields", "notes"])!;
    expect(setValue(text, notes, '{"type":"string"}')).toBe(`{
  "entities": {
    "Request": {
      "fields": {
        "title": "string!",
        "notes": {"type":"string"}
      }
    }
  }
}
`);
  });

  it("refuses to treat a non-object as a key container", () => {
    const root = parseJson(inline);
    const list = findPath(root, ["views", "requests", "list"])!;
    expect(() => insertEntry(inline, list, "extra", "1")).toThrow(JsonEditError);
  });
});

describe("object key removal", () => {
  const text = `{
  "fields": {
    "id": "string!",
    "title": "string!",
    "note": "text"
  }
}
`;
  const fields = () => findPath(parseJson(text), ["fields"])!;

  it("removes a middle key with its separator", () => {
    expect(removeEntry(text, fields(), "title")).toBe(text.replace('    "title": "string!",\n', ""));
  });

  it("removes the last key and the comma before it", () => {
    expect(removeEntry(text, fields(), "note")).toBe(text.replace(',\n    "note": "text"', ""));
  });

  it("empties an object that held one key", () => {
    const one = '{"fields": {"id": "string!"}}';
    expect(removeEntry(one, findPath(parseJson(one), ["fields"])!, "id")).toBe('{"fields": {}}');
  });

  it("refuses a missing key or a non-object", () => {
    expect(() => removeEntry(text, fields(), "missing")).toThrow(JsonEditError);
    const list = '{"roles": ["a"]}';
    expect(() => removeEntry(list, findPath(parseJson(list), ["roles"])!, "a")).toThrow(JsonEditError);
  });
});
