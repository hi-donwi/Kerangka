//! The engine: a compiled model, and the answers it gives.

mod access;
mod cell;
mod decision;
mod fields;
mod model;
mod plan;
mod statement;

pub use access::ReadScope;

use crate::error::{EvalError, ModelError};
use crate::eval::Functions;
use crate::value::Value;
use model::{Entity, Model};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::hash::{BuildHasher, RandomState};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

/// A record, or any other JSON object.
pub type Record = serde_json::Map<String, serde_json::Value>;

/// The JSON object that anything `serde` can write becomes: a struct of yours, or `json!({ … })`.
///
/// # Errors
///
/// [`ModelError::Json`] for what is no object.
pub fn record<T: Serialize>(value: &T) -> Result<Record, ModelError> {
    Ok(serde_json::from_value(serde_json::to_value(value)?)?)
}

/// How many decision tables may ask one another before the answer is given up.
const MAX_TABLES: usize = 16;

/// A model that is ready to run. It holds no state, so one may serve every thread of a program.
#[derive(Debug)]
pub struct Engine {
    pub(crate) model: Model,
}

impl Engine {
    /// Reads a compiled model (KIR), which is what `kerangka build` writes.
    ///
    /// ```
    /// let engine = kerangka::Engine::load(r#"{ "entities": {} }"#);
    /// assert!(engine.is_ok());
    /// ```
    ///
    /// # Errors
    ///
    /// [`ModelError`] for a document that is not JSON, and for one that has a part the engine could not
    /// run, such as a check that no compiler has read.
    pub fn load(kir: &str) -> Result<Self, ModelError> {
        let document: Value = serde_json::from_str(kir)?;
        Ok(Engine {
            model: Model::read(&document)?,
        })
    }

    /// The names of the entities, in the order of the model.
    pub fn entities(&self) -> impl Iterator<Item = &str> {
        self.model.entities.keys().map(String::as_str)
    }

    /// What a decision table answers for an input: an object of its outputs, or a list of such objects
    /// for a table that collects. `now` chooses between the periods of a table that names no field for
    /// its effective date.
    ///
    /// # Errors
    ///
    /// The code of why it does not decide: `DECISION_NO_MATCH`, `UNIQUE_VIOLATION`, `TABLE_NOT_FOUND`,
    /// or that of a period that does not cover the effective date.
    pub fn decide(
        &self,
        table: &str,
        input: &Record,
        now: Option<&str>,
    ) -> Result<serde_json::Value, Refusal> {
        let input = Value::Map(crate::value::map_from_json(input));
        self.decision(table)?
            .decide(table, &input, &self.tables(now))
            .map(|answer| answer.to_json())
    }

    fn entity(&self, name: &str) -> Result<&Entity, Refusal> {
        let unknown = || {
            Refusal::new(
                "UNKNOWN_ENTITY",
                format!("Entity '{name}' is not in the model"),
            )
        };
        self.model.entities.get(name).ok_or_else(unknown)
    }

    /// What an expression may call, at the moment of an operation or the clock's.
    fn tables<'e>(&'e self, now: Option<&'e str>) -> Tables<'e> {
        Tables {
            engine: self,
            asked: 0,
            now,
        }
    }
}

/// The decision tables of a model, as the functions an expression may call.
pub(crate) struct Tables<'e> {
    engine: &'e Engine,
    /// How many tables led to this one.
    asked: usize,
    now: Option<&'e str>,
}

impl Functions for Tables<'_> {
    fn call(&self, name: &str, args: Vec<Value>) -> Option<Result<Value, EvalError>> {
        let table = self.engine.model.decisions.get(name)?;
        let undecided = |refusal: Refusal| EvalError {
            code: refusal.code,
            message: refusal.message,
            undecided: true,
        };
        if self.asked >= MAX_TABLES {
            let message = format!("Decision table '{name}' asks itself for its answer");
            return Some(Err(undecided(Refusal::new("DECISION_TOO_DEEP", message))));
        }
        let tables = Tables {
            engine: self.engine,
            asked: self.asked + 1,
            now: self.now,
        };
        Some(table.call(name, args, &tables).map_err(undecided))
    }

    fn now(&self) -> Option<&str> {
        self.now
    }

    fn timezone(&self) -> &str {
        &self.engine.model.timezone
    }
}

/// Who asks for an operation.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Actor {
    /// The key of the user.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// The roles the user has.
    #[serde(default)]
    pub roles: Vec<String>,
    /// The tenant the request acts in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenant_id: Option<String>,
    /// Anything else an expression may read, such as `actor.department`.
    #[serde(flatten)]
    pub attributes: Record,
}

impl Actor {
    /// A user without a role.
    pub fn new(id: impl Into<String>) -> Self {
        Actor {
            id: Some(id.into()),
            ..Actor::default()
        }
    }

    /// The same user with one more role.
    #[must_use]
    pub fn role(mut self, role: impl Into<String>) -> Self {
        self.roles.push(role.into());
        self
    }

    /// The same user acting in a tenant.
    #[must_use]
    pub fn tenant(mut self, tenant: impl Into<String>) -> Self {
        self.tenant_id = Some(tenant.into());
        self
    }

    /// The same user with an attribute that expressions may read.
    #[must_use]
    pub fn attribute(
        mut self,
        name: impl Into<String>,
        value: impl Into<serde_json::Value>,
    ) -> Self {
        self.attributes.insert(name.into(), value.into());
        self
    }

    pub(crate) fn to_value(&self) -> Value {
        let mut map = crate::value::map_from_json(&self.attributes);
        let text = |value: &Option<String>| value.as_deref().map_or(Value::Null, Value::from);
        map.insert("id".into(), text(&self.id));
        map.insert(
            "roles".into(),
            Value::List(self.roles.iter().map(|role| role.as_str().into()).collect()),
        );
        map.insert("tenantId".into(), text(&self.tenant_id));
        Value::Map(map)
    }
}

/// A transition or an action to run on a record.
#[derive(Debug, Clone, Copy)]
pub struct Operation<'a> {
    pub(crate) entity: &'a str,
    pub(crate) name: &'a str,
    pub(crate) record: &'a Record,
    pub(crate) input: Option<&'a Record>,
    pub(crate) actor: Option<&'a Actor>,
    pub(crate) now: Option<&'a str>,
}

impl<'a> Operation<'a> {
    /// The operation `name` of an entity, on a record of it.
    pub fn new(entity: &'a str, name: &'a str, record: &'a Record) -> Self {
        Operation {
            entity,
            name,
            record,
            input: None,
            actor: None,
            now: None,
        }
    }

    /// The input of an action.
    #[must_use]
    pub fn input(self, input: &'a Record) -> Self {
        Operation {
            input: Some(input),
            ..self
        }
    }

    /// Who asks for it. An operation that requires a role is refused without one.
    #[must_use]
    pub fn actor(self, actor: &'a Actor) -> Self {
        Operation {
            actor: Some(actor),
            ..self
        }
    }

    /// The moment it happens, in ISO 8601, which is the clock's unless it is given.
    #[must_use]
    pub fn now(self, now: &'a str) -> Self {
        Operation {
            now: Some(now),
            ..self
        }
    }
}

/// Whether an operation moves a record through its workflow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
#[allow(missing_docs)]
pub enum OperationKind {
    Transition,
    Action,
}

/// An operation that an actor may run now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Available {
    /// The name to run it by.
    pub name: String,
    /// What it is.
    #[serde(rename = "type")]
    pub kind: OperationKind,
    /// What to call it on a button.
    pub label: String,
    /// The state a transition leads to.
    #[serde(
        default,
        rename = "targetStatus",
        skip_serializing_if = "Option::is_none"
    )]
    pub to: Option<String>,
}

/// What an operation comes to. Store the record and act on the effects, in one transaction.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Execution {
    /// The record after the operation. [`Engine::encode_record`] gives it the form it travels in.
    pub record: Record,
    /// The fields that changed, with their new values.
    pub patch: Record,
    /// The events it raises, which are among the effects too.
    pub events: Vec<CloudEvent>,
    /// What has to happen, in this order.
    pub effects: Vec<Effect>,
}

/// Something for the caller to do.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
#[non_exhaustive]
#[allow(missing_docs)]
pub enum Effect {
    /// Publish an event, from an outbox.
    Emit { event: CloudEvent },
    /// Call an extension of the host.
    Call {
        extension: String,
        input: serde_json::Value,
    },
    /// Store a record.
    Persist { entity: String, record: Record },
    /// Run `action` on the record `target` at a moment.
    Timer {
        at: String,
        action: String,
        target: String,
        payload: serde_json::Value,
    },
    /// Forget the timer of `action` on the record `target`.
    CancelTimer { target: String, action: String },
}

/// An event in the form of CloudEvents 1.0.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[non_exhaustive]
#[allow(missing_docs)]
pub struct CloudEvent {
    pub specversion: String,
    pub id: String,
    pub source: String,
    #[serde(rename = "type")]
    pub kind: String,
    /// The name the model gives the event, which is its type.
    pub name: String,
    pub time: String,
    pub datacontenttype: String,
    #[serde(default)]
    pub data: serde_json::Value,
    /// The key of the record.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subject: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tenantid: Option<String>,
}

/// One thing about a record that the model does not allow.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[non_exhaustive]
pub struct Violation {
    /// The code of the specification, such as `REQUIRED_FIELD`.
    pub code: Cow<'static, str>,
    /// The path of the field, such as `lines.0.qty`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub field: Option<String>,
    /// The rule or the invariant that does not hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    /// What is wrong, for the user.
    pub message: String,
}

impl Violation {
    fn new(
        code: impl Into<Cow<'static, str>>,
        field: Option<&str>,
        message: impl Into<String>,
    ) -> Self {
        Violation {
            code: code.into(),
            field: field.map(String::from),
            id: None,
            message: message.into(),
        }
    }
}

/// Why something is not done. It is an answer and not a fault: show it to the user who asked.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[error("{code}: {message}")]
#[non_exhaustive]
pub struct Refusal {
    /// The code of the specification, such as `PERMISSION_DENIED`, or the one a `fail` statement names.
    pub code: Cow<'static, str>,
    /// Why, for the user.
    pub message: String,
    /// What is wrong field by field, when that is the reason.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub violations: Vec<Violation>,
}

impl Refusal {
    pub(crate) fn new(code: impl Into<Cow<'static, str>>, message: impl Into<String>) -> Self {
        Refusal {
            code: code.into(),
            message: message.into(),
            violations: Vec::new(),
        }
    }
}

impl From<EvalError> for Refusal {
    fn from(error: EvalError) -> Self {
        Refusal::new(error.code, error.message)
    }
}

impl From<Violation> for Refusal {
    fn from(violation: Violation) -> Self {
        Refusal {
            violations: vec![violation.clone()],
            ..Refusal::new(violation.code, violation.message)
        }
    }
}

fn to_record(record: &Value) -> Record {
    record
        .as_map()
        .map(crate::value::map_to_json)
        .unwrap_or_default()
}

/// A key that no other event of this program has, nor, but by a chance of one in 2^64, of another.
fn event_id() -> String {
    static COUNT: AtomicU64 = AtomicU64::new(0);
    let since = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default();
    let count = COUNT.fetch_add(1, Ordering::Relaxed);
    let random = RandomState::new().hash_one((since, count));
    format!("evt_{}_{random:016x}_{count:x}", since.as_millis())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_engine_serves_every_thread() {
        fn shared<T: Send + Sync>() {}
        shared::<Engine>();
    }

    #[test]
    fn no_two_events_have_one_key() {
        let keys: std::collections::HashSet<_> = (0..1000).map(|_| event_id()).collect();
        assert_eq!(keys.len(), 1000);
    }
}
