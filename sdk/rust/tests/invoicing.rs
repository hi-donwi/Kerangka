//! A real model from end to end, with the types that `kerangka codegen --target rust` writes for it.
//! `packages/compiler/test/codegen-rust.test.ts` keeps both files in `model/` up to date.

#[allow(missing_docs, dead_code)]
#[path = "model/invoicing.rs"]
mod model;

use kerangka::{record, Actor, Effect, Engine, Operation, OperationKind, Record};
use model::{Invoice, InvoiceStatus, Line};
use std::error::Error;

fn engine() -> Engine {
    Engine::load(include_str!("model/invoicing.kir.json")).expect("the model of the examples loads")
}

fn draft() -> Invoice {
    let line = |qty, price: &str| Line {
        description: "Work".into(),
        qty,
        unit_price: price.into(),
    };
    Invoice {
        number: "INV-1".into(),
        customer: "cust-1".into(),
        issued_on: "2026-10-01".into(),
        due_date: "2026-10-31".into(),
        lines: Some(vec![line(3, "0.10"), line(1, "2.00")]),
        status: Some(InvoiceStatus::Draft),
        paid_at: None,
        total: None,
        audit_trail: None,
    }
}

#[test]
fn an_invoice_is_valid_and_sent() -> Result<(), Box<dyn Error>> {
    let engine = engine();
    let invoice = record(&draft())?;
    assert_eq!(engine.validate("Invoice", &invoice, None), []);

    let clerk = Actor::new("u-1").role("billing");
    let open = engine.available("Invoice", &invoice, Some(&clerk), None);
    assert!(
        open.iter()
            .any(|found| found.name == "send" && found.kind == OperationKind::Transition),
        "{open:?}"
    );

    let done = engine.run(Operation::new("Invoice", "send", &invoice).actor(&clerk))?;
    assert!(
        matches!(done.effects.last(), Some(Effect::Persist { entity, .. }) if entity == "Invoice")
    );

    // On the wire a decimal is a text again, which is what the generated type holds.
    let sent: Invoice =
        serde_json::from_value(engine.encode_record("Invoice", &done.record)?.into())?;
    assert_eq!(sent.status, Some(InvoiceStatus::Sent));
    assert_eq!(sent.total.as_deref(), Some("2.30"));
    assert_eq!(sent.lines, draft().lines);
    Ok(())
}

#[test]
fn a_refusal_names_its_code() -> Result<(), Box<dyn Error>> {
    let (engine, invoice) = (engine(), record(&draft())?);
    let guest = Actor::new("u-2").role("viewer");
    for request in [
        Operation::new("Invoice", "send", &invoice),
        Operation::new("Invoice", "send", &invoice).actor(&guest),
    ] {
        assert_eq!(engine.can(request).unwrap_err().code, "PERMISSION_DENIED");
        assert_eq!(engine.run(request).unwrap_err().code, "PERMISSION_DENIED");
    }

    let late = record(&Invoice {
        due_date: "2026-09-30".into(),
        ..draft()
    })?;
    assert!(
        !engine.validate("Invoice", &late, None).is_empty(),
        "due before it was issued"
    );
    Ok(())
}

#[test]
fn a_model_that_cannot_run_does_not_load() {
    let kir = include_str!("model/invoicing.kir.json");
    let broken = kir.replacen("\"$expr\"", "\"$exrp\"", 1);
    assert_ne!(kir, broken);
    assert!(Engine::load(&broken).is_err());
    assert!(Engine::load("{").is_err());
}

#[test]
fn threads_share_one_engine() -> Result<(), Box<dyn Error>> {
    let (engine, invoice) = (engine(), record(&draft())?);
    let clerk = Actor::new("u-1").role("billing");
    std::thread::scope(|threads| {
        let runs: Vec<_> = (0..4)
            .map(|_| {
                threads
                    .spawn(|| engine.run(Operation::new("Invoice", "send", &invoice).actor(&clerk)))
            })
            .collect();
        assert!(runs
            .into_iter()
            .all(|run| run.join().is_ok_and(|done| done.is_ok())));
    });
    Ok(())
}

#[test]
fn the_roles_of_a_declared_action_hold() {
    let engine = Engine::load(
        r#"{ "kir": "0.1", "app": "declared", "entities": { "Invoice": {
            "fields": { "id": { "type": "string" } },
            "permissions": { "update": ["clerk", "manager"] },
            "actions": {
                "create": { "roles": ["system"] },
                "update": { "roles": ["manager"] },
                "delete": { "roles": [] },
                "read": { "roles": ["system"] }
            }
        } } }"#,
    )
    .expect("the model loads");
    for (operation, role, allowed) in [
        ("create", "customer", false),
        ("create", "system", true),
        ("update", "clerk", false),
        ("update", "manager", true),
        // An empty list lets nobody.
        ("delete", "customer", false),
        // An action called "read" is not the reading of records.
        ("read", "customer", true),
    ] {
        let actor = Actor::new("u-1").role(role);
        let found = engine.can_operate("Invoice", operation, Some(&actor), None);
        assert_eq!(found.is_ok(), allowed, "{operation} by {role}: {found:?}");
    }
    let nobody = engine.can_operate("Invoice", "create", None, None);
    assert_eq!(nobody.unwrap_err().code, "PERMISSION_DENIED");
}

#[test]
fn a_write_sets_what_its_actor_may_set() -> Result<(), Box<dyn Error>> {
    let engine = Engine::load(
        r#"{ "kir": "0.1", "app": "staff", "multitenancy": { "field": "orgId" }, "entities": { "Person": {
            "fields": {
                "id": { "type": "string", "required": true },
                "ownerId": { "type": "string" },
                "name": { "type": "string" },
                "salary": { "type": "decimal", "precision": 12, "scale": 2, "permissions": {
                    "read": { "hr": true, "clerk": "ownerId == actor.id && actor.id != null" },
                    "create": { "clerk": "orgId == 'o-1' && salary < 5000" },
                    "update": ["hr"]
                } }
            }
        } } }"#,
    )?;
    let actor = |id: &str, role: &str| Actor {
        tenant_id: Some("o-1".into()),
        ..Actor::new(id).role(role)
    };
    let (hr, owner, other) = (
        actor("ann", "hr"),
        actor("bob", "clerk"),
        actor("cid", "clerk"),
    );
    let object = |json: &str| serde_json::from_str::<Record>(json).expect("a record");
    let accept = |input: &str, existing: Option<&Record>, actor: Option<&Actor>| {
        engine.accept_write("Person", &object(input), existing, actor)
    };
    let refused = |found: Result<Record, kerangka::Refusal>| {
        let refusal = found.expect_err("a field that is not theirs");
        assert_eq!(refusal.code, "PERMISSION_DENIED");
        let fields: Vec<_> = refusal.violations.iter().map(|v| v.field.clone()).collect();
        assert_eq!(fields, [Some("salary".to_string())], "{refusal}");
    };

    // The condition to create asks the record to be stored, with the tenant of the actor.
    accept(r#"{ "id": "p-1", "salary": "10.00" }"#, None, Some(&owner))?;
    refused(accept(
        r#"{ "id": "p-1", "salary": "9000.00" }"#,
        None,
        Some(&owner),
    ));
    refused(accept(r#"{ "id": "p-1", "salary": "10.00" }"#, None, None));

    let stored = object(
        r#"{ "id": "p-1", "orgId": "o-1", "ownerId": "bob", "name": "Bob", "salary": "4000.00" }"#,
    );
    let accepted = accept(
        r#"{ "name": "Rob", "salary": "4000.00" }"#,
        Some(&stored),
        Some(&owner),
    )?;
    assert_eq!(accepted, object(r#"{ "name": "Rob" }"#));
    // Who does not read the salary is not told whether a guess is right.
    for salary in ["4000.00", "4001.00"] {
        let input = format!(r#"{{ "salary": "{salary}" }}"#);
        refused(accept(&input, Some(&stored), Some(&other)));
        assert!(accept(&input, Some(&stored), Some(&hr)).is_ok());
    }

    assert_eq!(
        engine.hidden_fields("Person", Some(&other), Some(&stored))?,
        ["salary"]
    );
    assert_eq!(
        engine.visible_record("Person", &stored, Some(&owner))?,
        stored
    );
    let moved = accept(r#"{ "orgId": "o-2" }"#, Some(&stored), Some(&hr)).unwrap_err();
    assert_eq!(moved.code, "PERMISSION_DENIED");
    assert!(moved.violations.is_empty());
    Ok(())
}
