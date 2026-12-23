/**
 * Proves that the types of `kerangka codegen` compile, and that they read a real record and write it
 * back unchanged, in every language that has its tools here.
 *
 *   npm run build && node scripts/check-generated-types.mjs            # skips a language without tools
 *   node scripts/check-generated-types.mjs --require go python java    # fails on one, as CI does
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { compile, generateCode } from "../packages/compiler/dist/index.js";
import { Engine } from "../packages/engine-ts/dist/index.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Every type, and the names that a language is most likely to trip over.
const model = {
  kerangka: "0.1",
  app: "wire",
  entities: {
    Owner: { key: "number", fields: { number: "int!", name: "string!" } },
    Place: { embedded: true, fields: { city: "string!", since: "date" } },
    Item: {
      fields: {
        title: "string!",
        tenant_id: "string!",
        class: "string",
        date: "date!",
        dueDate: "date",
        createdAt: "datetime!",
        seenAt: "datetime",
        opensAt: "time",
        price: "decimal(20,2)!",
        discount: "decimal(8,3) = 0",
        count: "int!",
        views: "int = 0",
        weight: "float!",
        ratio: "float",
        active: "bool!",
        archived: "bool = false",
        stage: "enum(in_progress, 1st, void, on-hold)!",
        next: "enum(in_progress, done) = in_progress",
        owner: "ref(Owner)!",
        parent: "ref(Item)",
        place: "ref(Place)!",
        spare: "ref(Place)",
        places: "list<Place>!",
        tags: "list<string>",
        prices: "list<decimal>",
        days: "list<date>",
        moods: { type: "list", element: { type: "enum", values: ["good", "so-so"] } },
        extra: "json",
      },
    },
  },
};

const least = {
  id: "i-1",
  title: "A \"title\" with $signs and ünïcode",
  tenant_id: "t-1",
  date: "2026-10-01",
  createdAt: "2026-10-01T08:30:00.000Z",
  price: "900719925474099312.50",
  count: 9007199254740991,
  weight: 0.1,
  active: false,
  stage: "in_progress",
  owner: 7,
  place: { city: "Bandung" },
  places: [],
};
const full = {
  ...least,
  class: "first",
  dueDate: "2028-02-29",
  seenAt: "2026-10-01T23:59:59.123Z",
  opensAt: "08:30:00",
  discount: "0.500",
  views: 0,
  ratio: 2.5,
  archived: false,
  stage: "on-hold",
  next: "done",
  parent: "i-0",
  spare: { city: "Medan", since: "2020-01-31" },
  places: [{ city: "Solo", since: "1999-12-31" }, { city: "Kediri" }],
  tags: ["a", "b"],
  prices: ["1.10", "2.00"],
  days: ["2026-10-01"],
  moods: ["so-so", "good"],
  extra: { any: [1, "two", null] },
};

const kir = compile(JSON.stringify(model));
const engine = new Engine(kir);
const lines = [least, full].map((record) => JSON.stringify(record));

/** Each writes its project and says how to build it and how to run it. A run reads one record a line. */
const languages = {
  typescript: {
    tool: ["node", "--version"],
    files: () => ({
      "models.ts": generateCode(kir, "ts"),
      "check.ts": `import type { CreateItemPayload, Item } from "./models.js";
export const least: Item = ${lines[0]};
export const full: Item = ${lines[1]};
export const sent: CreateItemPayload = least;
// @ts-expect-error A record holds the key of its owner, not the owner.
export const nested: Item = { ...least, owner: { number: 7, name: "x" } };
// @ts-expect-error The model does not have this value.
export const unknown: Item = { ...least, stage: "elsewhere" };
`,
    }),
    build: [[process.execPath, join(root, "node_modules/typescript/bin/tsc"), "--noEmit", "--strict", "--module", "nodenext", "--target", "es2022", "check.ts"]],
  },
  python: {
    tool: ["python3", "-c", "import pydantic"],
    files: () => ({
      "models.py": generateCode(kir, "python"),
      "check.py": `import sys
from models import Item
for line in sys.stdin:
    print(Item.model_validate_json(line).model_dump_json(by_alias=True, exclude_unset=True))
`,
    }),
    run: ["python3", "check.py"],
  },
  go: {
    tool: ["go", "version"],
    files: () => ({
      "models.go": generateCode(kir, "go", { packageName: "main" }),
      "go.mod": "module wire\n\ngo 1.22\n\nrequire github.com/shopspring/decimal v1.4.0\n",
      "main.go": `package main

import (
	"encoding/json"
	"errors"
	"io"
	"log"
	"os"
)

func main() {
	records := json.NewDecoder(os.Stdin)
	records.DisallowUnknownFields()
	for {
		var item Item
		err := records.Decode(&item)
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			log.Fatal(err)
		}
		if err := json.NewEncoder(os.Stdout).Encode(item); err != nil {
			log.Fatal(err)
		}
	}
}
`,
    }),
    build: [["go", "mod", "tidy"], ["go", "vet", "."], ["go", "build", "-o", "check", "."]],
    run: ["./check"],
    // An enum is a text with constants, which Go does not check.
    open: true,
  },
  rust: {
    tool: ["cargo", "--version"],
    files: () => ({
      "src/models.rs": generateCode(kir, "rust"),
      "Cargo.toml": `[package]
name = "wire"
version = "0.0.0"
edition = "2021"

[dependencies]
serde = { version = "1", features = ["derive"] }
serde_json = "1"

[workspace]
`,
      "src/main.rs": `#[allow(dead_code)]
mod models;

fn main() {
    for line in std::io::stdin().lines() {
        let item: models::Item = serde_json::from_str(&line.unwrap()).unwrap();
        println!("{}", serde_json::to_string(&item).unwrap());
    }
}
`,
    }),
    build: [["cargo", "build", "--quiet"]],
    run: ["target/debug/wire"],
  },
  dart: {
    tool: ["dart", "--version"],
    files: () => ({
      "pubspec.yaml": "name: wire\nenvironment:\n  sdk: ^3.0.0\n",
      "lib/models.dart": generateCode(kir, "dart"),
      "bin/check.dart": `import 'dart:convert';
import 'dart:io';
import 'package:wire/models.dart';

void main() {
  for (var line = stdin.readLineSync(encoding: utf8); line != null; line = stdin.readLineSync(encoding: utf8)) {
    stdout.add(utf8.encode('\${jsonEncode(Item.fromJson(jsonDecode(line)).toJson())}\\n'));
  }
}
`,
    }),
    build: [["dart", "pub", "get", "--offline"], ["dart", "analyze", "--fatal-warnings"]],
    run: ["dart", "run", "bin/check.dart"],
  },
  java: {
    tool: ["mvn", "--version"],
    files: () => ({
      "src/main/java/wire/Models.java": generateCode(kir, "java", { packageName: "wire" }),
      "src/main/java/wire/Check.java": `package wire;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.fasterxml.jackson.databind.SerializationFeature;
import com.fasterxml.jackson.datatype.jsr310.JavaTimeModule;
import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.PrintStream;
import java.nio.charset.StandardCharsets;

final class Check {
    public static void main(String[] args) throws Exception {
        var json = new ObjectMapper().registerModule(new JavaTimeModule())
            .disable(SerializationFeature.WRITE_DATES_AS_TIMESTAMPS);
        var out = new PrintStream(System.out, true, StandardCharsets.UTF_8);
        var in = new BufferedReader(new InputStreamReader(System.in, StandardCharsets.UTF_8));
        for (var line = in.readLine(); line != null; line = in.readLine()) {
            out.println(json.writeValueAsString(json.readValue(line, Models.Item.class)));
        }
    }
}
`,
      "pom.xml": `<project xmlns="http://maven.apache.org/POM/4.0.0">
  <modelVersion>4.0.0</modelVersion>
  <groupId>wire</groupId><artifactId>wire</artifactId><version>0</version>
  <properties>
    <maven.compiler.release>21</maven.compiler.release>
    <project.build.sourceEncoding>UTF-8</project.build.sourceEncoding>
  </properties>
  <dependencies>
    <dependency>
      <groupId>com.fasterxml.jackson.datatype</groupId>
      <artifactId>jackson-datatype-jsr310</artifactId>
      <version>2.18.2</version>
    </dependency>
  </dependencies>
</project>
`,
    }),
    build: [["mvn", "-q", "-B", "compile", "dependency:copy-dependencies"]],
    run: ["java", "-cp", "target/classes:target/dependency/*", "wire.Check"],
  },
};

/** An instant has more than one spelling, and a field without a value may be left out or null. */
function meaning(value) {
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value)) return new Date(value).toISOString();
  if (Array.isArray(value)) return value.map(meaning);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([, held]) => held !== null).map(([key, held]) => [key, meaning(held)]));
}

function call([command, ...args], cwd, input) {
  const done = spawnSync(command, args, { cwd, input, encoding: "utf8", timeout: 300_000 });
  return { ok: done.status === 0, out: done.stdout ?? "", said: `${done.stdout ?? ""}${done.stderr ?? ""}${done.error ?? ""}`.trim() };
}

function check(name) {
  const { files, build = [], run, open } = languages[name];
  const folder = mkdtempSync(join(tmpdir(), `kerangka-${name}-`));
  try {
    for (const [file, text] of Object.entries(files())) {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), text);
    }
    for (const step of build) {
      const { ok, said } = call(step, folder);
      if (!ok) return `${step.slice(0, 3).join(" ")} failed:\n${said}`;
    }
    if (!run) return undefined;

    const { ok, out, said } = call(run, folder, `${lines.join("\n")}\n`);
    if (!ok) return `it cannot read a record:\n${said}`;
    const written = out.trim().split("\n").map((line) => JSON.parse(line));
    for (const [index, record] of [least, full].entries()) {
      if (!isDeepStrictEqual(meaning(written[index]), meaning(record))) {
        return `it wrote another record:\n  ${JSON.stringify(record)}\n  ${JSON.stringify(written[index])}`;
      }
      const errors = engine.validate("Item", written[index]);
      if (errors.length > 0) return `the engine refuses what it wrote: ${JSON.stringify(errors)}`;
    }
    if (!open && call(run, folder, `${JSON.stringify({ ...least, stage: "elsewhere" })}\n`).ok) {
      return "it read an enum value that the model does not have";
    }
    return undefined;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

for (const record of [least, full]) {
  const errors = engine.validate("Item", record);
  if (errors.length > 0) throw new Error(`The records of this check are invalid: ${JSON.stringify(errors)}`);
}

const required = process.argv[2] === "--require";
const asked = process.argv.slice(required ? 3 : 2);
let failed = false;
for (const name of asked.length > 0 ? asked : Object.keys(languages)) {
  if (!languages[name]) throw new Error(`No language '${name}'. There are: ${Object.keys(languages).join(", ")}`);
  const present = call(languages[name].tool, root).ok;
  const fault = present ? check(name) : `${languages[name].tool.join(" ")} does not work here`;
  const skipped = !present && !required;
  failed ||= Boolean(fault) && !skipped;
  console.log(`[${fault ? (skipped ? "SKIP" : "FAIL") : "PASS"}] ${name}${fault ? `: ${fault}` : ""}`);
}
process.exitCode = failed ? 1 : 0;
