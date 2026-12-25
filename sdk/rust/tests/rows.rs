//! What an embedded entity declares holds for its rows.

use kerangka::Engine;
use serde_json::{json, Value};

const MODEL: &str = r#"{"kir":"0.1","app":"rows","entities":{
  "Line":{"embedded":true,"fields":{"qty":{"type":"int"},"price":{"type":"int"},
      "sub":{"type":"int","compute":{"$expr":"*","args":[{"$bind":"qty"},{"$bind":"price"}]}}},
    "rules":[{"id":"qty","message":"a quantity","field":"qty","check":{"$expr":">","args":[{"$bind":"qty"},{"literal":0}]}}]},
  "Order":{"key":"id","fields":{"id":{"type":"string"},
    "lines":{"type":"list","element":{"type":"ref","target":"Line"}}}}}}"#;

#[test]
fn a_row_is_computed_and_held_to_the_rules_of_its_entity() {
    let engine = Engine::load(MODEL).expect("a model");
    let record =
        json!({ "lines": [{ "qty": 2, "price": 3, "sub": 99 }, { "qty": 0, "price": 3 }] });
    let record = record.as_object().expect("an object");

    let computed = engine.compute("Order", record).expect("computed");
    assert_eq!(computed["lines"][0]["sub"], Value::from(6));

    let found: Vec<_> = engine
        .validate("Order", record, None)
        .into_iter()
        .map(|violation| (violation.code, violation.field))
        .collect();
    assert_eq!(found.len(), 1, "{found:?}");
    assert_eq!(found[0].0.to_string(), "RULE_FAILED");
    assert_eq!(found[0].1.as_deref(), Some("lines.1.qty"));
}
