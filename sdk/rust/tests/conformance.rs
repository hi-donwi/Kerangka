//! The shared suites (`conformance/`), which every engine has to answer in the same way.
//!
//! `shorthand-expansion` and `modules` are suites of the compiler, which this crate does not have. The
//! models of the others are read in the form the compiler gave them.

use kerangka::{Actor, Effect, Engine, Execution, Expression, Operation, Record, Refusal};
use serde_json::{json, value::RawValue, Value};
use std::collections::HashMap;
use std::path::PathBuf;

fn read<T: serde::de::DeserializeOwned>(file: &str) -> T {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../conformance")
        .join(file);
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}

/// Models as they are written, since the order of their fields is the order they are computed in.
#[derive(serde::Deserialize)]
struct Compiled {
    types: Box<RawValue>,
    models: HashMap<String, HashMap<String, Box<RawValue>>>,
}

/// Runs `check` on every case and reports all that fail, not only the first.
fn each_case(suite: &str, expected: usize, check: impl Fn(&Value, &str) -> Result<(), String>) {
    let suite_file: Value = read(&format!("cases/{suite}.json"));
    let cases = suite_file["cases"].as_array().expect("a list of cases");
    let failed: Vec<String> = cases
        .iter()
        .filter_map(|case| {
            let id = case["id"].as_str().expect("an id");
            check(case, id)
                .err()
                .map(|problem| format!("{id}: {problem}"))
        })
        .collect();
    assert!(
        cases.len() >= expected,
        "{suite} has {} cases, fewer than the {expected} it had",
        cases.len()
    );
    assert!(
        failed.is_empty(),
        "{} of {} failed:\n{}",
        failed.len(),
        cases.len(),
        failed.join("\n")
    );
}

/// The compiled models of a suite, each an engine by the id of its case.
fn engines(suite: &str) -> impl Fn(&str) -> Engine {
    let Compiled { types, mut models } = read("compiled/models.json");
    let models = models
        .remove(suite)
        .unwrap_or_else(|| panic!("no model of {suite} is compiled"));
    move |id| {
        let model = models[id].get().strip_prefix('{').expect("an object");
        let document = format!("{{\"types\":{types},{model}");
        Engine::load(&document).unwrap_or_else(|error| panic!("{id}: {error}"))
    }
}

fn object(value: &Value) -> Record {
    value.as_object().cloned().unwrap_or_default()
}

fn actor(value: &Value) -> Option<Actor> {
    (!value.is_null()).then(|| serde_json::from_value(value.clone()).expect("an actor"))
}

fn same(what: &str, found: &Value, expected: &Value) -> Result<(), String> {
    // 14 and 14.0 are one number.
    let equal = match (found.as_f64(), expected.as_f64()) {
        (Some(found), Some(expected)) => found == expected,
        _ => found == expected,
    };
    equal
        .then_some(())
        .ok_or_else(|| format!("{what} is {found}, not {expected}"))
}

fn check_execution(outcome: Result<Execution, Refusal>, expect: &Value) -> Result<(), String> {
    let done = match outcome {
        Err(refusal) if expect["ok"] == false => {
            let expected = expect
                .get("error")
                .cloned()
                .unwrap_or_else(|| json!(refusal.code));
            return same("the code", &json!(refusal.code), &expected);
        }
        Err(refusal) => return Err(format!("refused with {refusal}")),
        Ok(_) if expect["ok"] == false => return Err("was not refused".into()),
        Ok(done) => done,
    };
    for (field, expected) in object(&expect["record"]) {
        same(
            &field,
            done.record.get(&field).unwrap_or(&Value::Null),
            &expected,
        )?;
    }
    if expect.get("events").is_some() {
        let events = done
            .events
            .iter()
            .map(|event| json!({ "name": event.kind, "data": event.data }));
        same("events", &events.collect(), &expect["events"])?;
    }
    if expect.get("effects").is_some() {
        same("effects", &json!(done.effects), &expect["effects"])?;
    }
    let stores = matches!(done.effects.last(), Some(Effect::Persist { record, .. }) if *record == done.record);
    stores
        .then_some(())
        .ok_or_else(|| "the last effect does not store the record".into())
}

#[test]
fn k1_expressions() {
    each_case("k1-expressions", 108, |case, _| {
        let input = &case["input"];
        let expression = match input.get("ast") {
            Some(ast) => Expression::from_json(ast).map_err(|error| error.to_string())?,
            None => {
                let source = input["expr"].as_str().ok_or("has no expression")?;
                Expression::parse(source).map_err(|error| error.to_string())?
            }
        };
        if let Some(ast) = case["expect"].get("ast") {
            same("the tree", &expression.to_json(), ast)?;
        }
        let found = expression.evaluate(&object(&input["context"]));
        match (
            case["expect"].get("value"),
            case["expect"].get("error"),
            found,
        ) {
            (Some(expected), _, Ok(found)) => same("the value", &found, expected),
            (_, Some(expected), Err(error)) => same("the code", &json!(error.code), expected),
            (None, None, _) => Ok(()),
            (.., found) => Err(format!("the answer is {found:?}, not {}", case["expect"])),
        }
    });
}

#[test]
fn decision_tables() {
    each_case("decision-tables", 24, |case, _| {
        let model = json!({ "decisions": { "Table": case["input"]["table"] } });
        let engine = Engine::load(&model.to_string()).map_err(|error| error.to_string())?;
        let expect = &case["expect"];
        match engine.decide("Table", &object(&case["input"]["values"]), None) {
            Ok(outputs) => {
                same("matched", &json!(true), &expect["matched"])?;
                same("outputs", &outputs, &expect["outputs"])
            }
            Err(refusal) => {
                same("matched", &json!(false), &expect["matched"])?;
                same("the code", &json!(refusal.code), &expect["code"])
            }
        }
    });
}

#[test]
fn validation_rules() {
    let engine = engines("validation-rules");
    each_case("validation-rules", 68, |case, id| {
        let engine = engine(id);
        let entity = entity(case);
        let found = engine.validate(&entity, &object(&case["input"]["record"]), None);
        let expect = &case["expect"];
        same("valid", &json!(found.is_empty()), &expect["valid"])?;
        let has = |key: &str, of: &dyn Fn(&kerangka::Violation) -> bool| {
            let is_met = expect.get(key).is_none() || found.iter().any(of);
            is_met
                .then_some(())
                .ok_or_else(|| format!("{key} {} is not among {found:?}", expect[key]))
        };
        has("errorCode", &|violation| {
            expect["errorCode"] == *violation.code
        })?;
        has("errorField", &|violation| {
            expect["errorField"].as_str() == violation.field.as_deref()
        })
    });
}

#[test]
fn workflow_transitions() {
    let engine = engines("workflow-transitions");
    each_case("workflow-transitions", 31, |case, id| {
        let engine = engine(id);
        let input = &case["input"];
        let (entity, record) = (entity(case), object(&input["record"]));
        let name = input["transition"].as_str().ok_or("has no transition")?;
        let actor = actor(&input["actor"]);
        let mut operation = Operation::new(&entity, name, &record);
        if let Some(actor) = &actor {
            operation = operation.actor(actor);
        }
        let mut expect = case["expect"].clone();
        // The suite asks for a transition, and this engine for an operation, by its name.
        if expect["error"] == "UNKNOWN_TRANSITION" {
            expect["error"] = json!("UNKNOWN_OPERATION");
        }
        check_execution(engine.run(operation), &expect)
    });
}

#[test]
fn operations() {
    let engine = engines("operations");
    each_case("operations", 35, |case, id| {
        let engine = engine(id);
        let text = |key: &str| case["input"][key].as_str().ok_or(format!("has no {key}"));
        let (record, input) = (
            object(&case["input"]["record"]),
            object(&case["input"]["input"]),
        );
        let actor = actor(&case["input"]["actor"]);
        let mut operation = Operation::new(text("entity")?, text("operation")?, &record)
            .input(&input)
            .now(text("now")?);
        if let Some(actor) = &actor {
            operation = operation.actor(actor);
        }
        check_execution(engine.run(operation), &case["expect"])
    });
}

#[test]
fn decimal_output() {
    let engine = engines("decimal-output");
    each_case("decimal-output", 8, |case, id| {
        let found = engine(id).encode_record(&entity(case), &object(&case["input"]["record"]));
        same(
            "the record",
            &json!(found.map_err(|refusal| refusal.to_string())?),
            &case["expect"]["record"],
        )
    });
}

/// The entity a case is about: the one it names, or the only one of its model.
fn entity(case: &Value) -> String {
    let input = &case["input"];
    let only = || object(&input["model"]["entities"]).keys().next().cloned();
    input["entity"]
        .as_str()
        .map(String::from)
        .or_else(only)
        .expect("an entity")
}
