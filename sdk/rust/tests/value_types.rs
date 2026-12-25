//! The values of object types (ADR-0066).

use kerangka::Engine;
use serde_json::{json, Value};

const MODEL: &str = r#"{"kir":"0.1","app":"types","types":{
  "Money":{"fields":{"amount":{"type":"decimal","required":true},"currency":{"type":"string","required":true,"default":"USD"}},
    "rules":[{"id":"Money_rule_1","message":"three letters","check":{"$expr":"==","args":[{"$expr":"len","args":[{"$bind":"currency"}]},{"literal":3}]}}]}},
  "entities":{"Doc":{"key":"id","fields":{"id":{"type":"string"},"total":{"type":"Money"},
    "parts":{"type":"list","element":{"type":"Money","required":true}}}}}}"#;

fn found(engine: &Engine, record: &Value) -> Vec<String> {
    let record = record.as_object().expect("an object");
    engine
        .validate("Doc", record, None)
        .iter()
        .map(|violation| {
            format!(
                "{} {}",
                violation.code,
                violation.field.as_deref().unwrap_or("")
            )
        })
        .collect()
}

#[test]
fn a_value_of_an_object_type_holds_what_its_type_says() {
    let engine = Engine::load(MODEL).expect("a model");
    for (record, expected) in [
        (json!({ "total": { "amount": "1.00" } }), vec![]),
        (json!({ "total": "" }), vec![]),
        (json!({ "total": "1.00" }), vec!["TYPE_MISMATCH total"]),
        (
            json!({ "total": { "amount": "1.00", "currency": "TOOLONG" } }),
            vec!["RULE_FAILED total"],
        ),
        (
            json!({ "total": { "amount": "1.00", "extra": 1 } }),
            vec!["UNKNOWN_FIELD total.extra"],
        ),
        (
            json!({ "parts": [{ "currency": "USD" }] }),
            vec!["REQUIRED_FIELD parts.0.amount"],
        ),
    ] {
        assert_eq!(found(&engine, &record), expected, "{record}");
    }
}

#[test]
fn a_type_that_was_not_compiled_refuses_its_values() {
    let model = r#"{"kir":"0.1","app":"types","types":{"Money":{"fields":{"amount":"decimal!"}}},
      "entities":{"Doc":{"fields":{"total":{"type":"Money"}}}}}"#;
    let engine = Engine::load(model).expect("a model");
    let record = json!({ "total": { "amount": "1.00" } });
    assert_eq!(found(&engine, &record), vec!["TYPE_UNSUPPORTED total"]);
}
