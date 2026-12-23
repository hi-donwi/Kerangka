//! The sidecar against the real command. CI builds it first; to run this one yourself:
//! `npm run build && cargo test -- --include-ignored`.

use kerangka::{Sidecar, SidecarError};
use serde_json::json;
use std::path::Path;
use std::process::Command;

fn serve(model: &str) -> Sidecar {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut command = Command::new("node");
    command
        .arg(root.join("packages/cli/dist/bin/kerangka.js"))
        .arg("serve")
        .arg(root.join(model))
        .arg("--stdio");
    Sidecar::spawn(&mut command).expect("node starts")
}

#[test]
#[ignore = "needs the built command"]
fn a_record_is_stored_and_moved() -> Result<(), SidecarError> {
    let mut sidecar = serve("examples/todo.kerangka.json");
    let todo =
        json!({ "id": "t-1", "title": "Write a test", "completed": false, "priority": "low" });
    sidecar.call("put", json!({ "entity": "Todo", "record": todo }))?;

    let done = sidecar.call(
        "run",
        json!({ "action": "Todo.toggle", "record": { "id": "t-1" } }),
    )?;
    assert_eq!(done["ok"], true, "{done}");
    let stored = sidecar.call("get", json!({ "entity": "Todo", "id": "t-1" }))?;
    assert_eq!(stored["record"]["completed"], true);

    let refused = sidecar.call(
        "run",
        json!({ "action": "Todo.fly", "record": { "id": "t-1" } }),
    )?;
    assert_eq!(refused["ok"], false, "a refusal is an answer");
    Ok(())
}

#[test]
#[ignore = "needs the built command"]
fn a_request_that_cannot_be_read_does_not_end_the_session() -> Result<(), SidecarError> {
    let mut sidecar = serve("examples/todo.kerangka.json");
    let unknown = sidecar.call("fly", json!({})).unwrap_err();
    assert!(
        matches!(unknown, SidecarError::Refused { code: -32601, .. }),
        "{unknown}"
    );
    assert_eq!(
        sidecar.call("describe", json!({}))?["entities"],
        json!(["Todo"])
    );
    Ok(())
}

#[test]
fn a_process_that_ends_is_an_error_and_not_a_wait() {
    let mut sidecar =
        Sidecar::spawn(&mut Command::new("true")).expect("a command that ends at once");
    assert!(matches!(
        sidecar.call("describe", json!({})),
        Err(SidecarError::Io(_))
    ));
}
