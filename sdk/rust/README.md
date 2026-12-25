# Kerangka Rust SDK

- **Specification version:** 0.1
- **Status:** Draft. Passes every engine suite of the shared [conformance tests](../../conformance/README.md)
- **License:** Apache-2.0
- **Rust:** 1.85 or later

Runs Kerangka models inside a Rust program. The engine validates records, computes their fields, runs
decision tables, decides who may do what, and works out what a transition or an action changes. It
needs no server and no JavaScript at run time. The `kerangka` command compiles the model once, at
build time.

## Use

The crate is not on crates.io yet:

```toml
[dependencies]
kerangka = { git = "https://github.com/hi-donwi/Kerangka" }
serde = { version = "1", features = ["derive"] }
serde_json = "1"
```

Compile the model, and write its types if you want them:

```bash
kerangka build invoicing.kerangka.json -o invoicing.kir.json
kerangka codegen invoicing.kerangka.json --target rust -o src/model.rs
```

```rust
use kerangka::{record, Actor, Effect, Engine, Operation};

let engine = Engine::load(include_str!("../invoicing.kir.json"))?;
let invoice = record(&invoice)?; // any type that serde can write
let clerk = Actor::new("u-1").role("billing");

match engine.run(Operation::new("Invoice", "send", &invoice).actor(&clerk)) {
    Ok(done) => {
        for effect in &done.effects {
            match effect {
                Effect::Persist { entity, record, .. } => store.save(entity, record)?,
                other => queue.push(other)?, // events, calls and timers
            }
        }
    }
    Err(refusal) => println!("{}: {}", refusal.code, refusal.message),
}
```

`run` changes nothing by itself. It gives the new record and the effects, and your program stores and
sends them. A decimal is a text in JSON, such as `"150.00"`, and is computed exactly.

| To | Call |
|---|---|
| Check a record | `validate`, and `accept_write` for one that a caller sends, with the actor who sends it |
| Know what an actor may do | `can`, `available`, `can_operate`, and `can_use_field` for one field |
| Answer a record | `visible_record`, without the fields that the actor may not read, then `encode_record` |
| Run a transition or an action | `run` |
| Ask a decision table | `decide` |
| Fill in and compute fields | `apply_defaults`, `compute` |
| Limit what an actor reads | `authorize_read`, whose `allows` you must ask for every record |
| Evaluate one K1 expression | `Expression::parse(…)?.evaluate(…)` |

An `Engine` is `Send` and `Sync`. Load it once and share it between threads.

## What it does not do

It keeps to one record at a time, so these stay with the TypeScript engine or the sidecar: storing
records, planning queries and KPIs, running policies that answer an event, and recurring schedules.
It serves no HTTP. It reads compiled models only, and `Engine::load` refuses a model with an
expression that it does not know.

## The whole runtime, as a child process

`Sidecar` drives `kerangka serve --stdio`, which has all of the above. It needs Node.js.

```rust
use kerangka::Sidecar;
use serde_json::json;

let mut sidecar = Sidecar::start("invoicing.kerangka.json")?;
let sent = sidecar.call("run", json!({
    "action": "Invoice.send",
    "record": { "id": "INV-1" },
    "actor": { "id": "u-1", "roles": ["billing"] },
}))?;
```

## Develop

```bash
cargo test
```

The tests read the shared cases in `conformance/`. The tests of the sidecar need the built command:
`npm run build` in the root, then `cargo test -- --include-ignored`.
