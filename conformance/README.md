# Kerangka Conformance Test Suite

Specification Version: 0.1
Status: Draft
License: CC BY 4.0 (test specifications) / Apache-2.0 (harness code)

## Overview

The Kerangka conformance test suite provides language-neutral test fixtures in JSON format that every Kerangka compiler and engine is measured against, in whatever language it is written.

## Structure

```
conformance/
├── README.md                          # Documentation and instructions
├── schema/
│   └── conformance-suite.schema.json  # Schema for test case definitions
├── cases/
│   ├── k1-expressions.json            # Infix syntax, AST output, and evaluation
│   ├── shorthand-expansion.json       # Field shorthand to canonical definition
│   ├── workflow-transitions.json      # State machines, roles, and guards
│   ├── validation-rules.json          # Field validation, rules, and invariants
│   ├── operations.json                # Statements, input, events, timers, and checks after an operation
│   ├── decision-tables.json           # Which rows match, and what the table answers
│   ├── decimal-output.json            # Decimals written as wire strings at the declared scale
│   ├── access.json                    # Which records an actor may read, list, change and delete
│   ├── field-access.json              # Which fields of a record an actor may read, set and change
│   └── modules.json                   # Multi-file model composition
├── compiled/
│   └── models.json                    # The models of the cases, compiled, for engines without a compiler
└── conformance.test.ts                # TypeScript reference test runner
```

## Running the Conformance Suite

Run with npm/vitest:
```bash
npm run test:conformance
```
or via the root vitest suite:
```bash
npx vitest run conformance
```

## Which Engine Runs Which Suite

A suite that an engine does not run says nothing about that engine. Two suites are about the
compiler, of which there is one (ADR-0002).

| Suite | Cases | TypeScript | Rust | Go | Python |
|---|---|---|---|---|---|
| `k1-expressions` | 108 | yes | yes | no | no |
| `validation-rules` | 81 | yes | yes | no | no |
| `workflow-transitions` | 32 | yes | yes | partly | partly |
| `operations` | 63 | yes | yes | no | no |
| `decision-tables` | 24 | yes | yes | yes | yes |
| `decimal-output` | 8 | yes | yes | no | no |
| `access` | 31 | yes | yes | partly | partly |
| `field-access` | 24 | yes | yes | yes | yes |
| `shorthand-expansion` | 40 | yes | compiler | compiler | compiler |
| `modules` | 6 | yes | compiler | compiler | compiler |

Partly means that the engine refuses a case that asks for more than it does: a transition by the name of
what it lacks, and a condition of a grant by granting nothing.

The Dart SDK runs `field-access`, and `access` partly. The Java SDK runs none.

## Adding an Engine

An engine reads compiled models (KIR). `compiled/models.json` holds the compiled model of every case
under `models.<suite>.<case id>`, so a new engine needs no compiler to run the suites. Keep the order
of the keys when you read it: fields, statements and rows run in the order of the document. Only the
computed fields have an order of their own, in `computeOrder`, where one reads another.

After a change to a case or to the compiler, write the file again:

```bash
npx vitest run conformance -u
```
