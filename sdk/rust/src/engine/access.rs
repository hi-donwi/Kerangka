//! Who may read, write and operate on an entity (`spec/semantics/permissions.md`, ADR-0040, ADR-0056).

use super::model::{Entity, Grant, Permission};
use super::{to_record, Actor, Engine, Record, Refusal, Violation};
use crate::eval::holds;
use crate::value::{Map, Value, NULL};
use std::cmp::Ordering;

/// What a store keeps for every record on its own account, whatever the model declares.
const STORE_OWNED: [&str; 14] = [
    "version",
    "deleted",
    "deletedAt",
    "createdAt",
    "updatedAt",
    "createdBy",
    "updatedBy",
    "deleted_at",
    "created_at",
    "updated_at",
    "created_by",
    "updated_by",
    "tenantId",
    "tenant_id",
];

/// The records of an entity that an actor may read.
#[derive(Debug)]
pub struct ReadScope<'e> {
    engine: &'e Engine,
    entity: &'e Entity,
    predicate: Option<Value>,
    actor: Value,
}

impl ReadScope<'_> {
    /// The condition on a record, in the form of the compiled model (`["==", ["get", "tenantId"], "t1"]`),
    /// for a database to select by. `None` when every record may be read.
    pub fn predicate(&self) -> Option<serde_json::Value> {
        self.predicate.as_ref().map(Value::to_json)
    }

    /// Whether the actor may read this record. Ask it of every record a database returned.
    pub fn allows(&self, record: &Record) -> bool {
        let record = self.engine.decoded(self.entity, record);
        self.predicate
            .as_ref()
            .is_none_or(|predicate| matches(predicate, &record, &self.actor))
    }
}

impl Engine {
    /// Which records of an entity an actor may read: those of its tenant that are not deleted and that
    /// the entity's `readFilter` keeps.
    ///
    /// # Errors
    ///
    /// `PERMISSION_DENIED` when the entity is of a tenant and the actor has none.
    pub fn authorize_read(
        &self,
        entity: &str,
        actor: Option<&Actor>,
    ) -> Result<ReadScope<'_>, Refusal> {
        let name = entity;
        let entity = self.entity(name)?;
        let field = |name: &str| Value::List(vec!["get".into(), name.into()]);
        let mut conditions = Vec::new();
        if self.is_of_tenant(entity) {
            let Some(tenant) = actor.and_then(|actor| actor.tenant_id.as_deref()) else {
                let message =
                    format!("'{name}' is tenant-scoped and the request established no tenant");
                return Err(Refusal::new("PERMISSION_DENIED", message));
            };
            conditions.push(Value::List(vec![
                "==".into(),
                field(self.tenant_field(entity)),
                tenant.into(),
            ]));
        }
        if entity.fields.contains_key("deleted") {
            conditions.push(Value::List(vec![
                "==".into(),
                field("deleted"),
                Value::Bool(false),
            ]));
        } else if entity.fields.contains_key("deletedAt") {
            conditions.push(Value::List(vec!["is_null".into(), field("deletedAt")]));
        }
        conditions.extend(entity.read_filter.clone());
        let predicate = match conditions.len() {
            0 | 1 => conditions.pop(),
            _ => Some(Value::List(
                std::iter::once("and".into()).chain(conditions).collect(),
            )),
        };
        Ok(ReadScope {
            engine: self,
            entity,
            predicate,
            actor: actor.map_or(Value::Null, Actor::to_value),
        })
    }

    /// Whether an actor may `create`, `read`, `update` or `delete` records of an entity. An operation
    /// that the model says nothing about is open to everyone.
    ///
    /// The roles of an action that the model declares as `create`, `update` or `delete` count as well.
    /// Its guard does not: ask [`Engine::can`] for it, with the input.
    ///
    /// # Errors
    ///
    /// `PERMISSION_DENIED`, or `PERMISSION_NEEDS_RECORD` when the answer depends on the record and
    /// none was given: load it, and ask again.
    pub fn can_operate(
        &self,
        entity: &str,
        operation: &str,
        actor: Option<&Actor>,
        record: Option<&Record>,
    ) -> Result<(), Refusal> {
        let name = entity;
        let entity = self.entity(name)?;
        let denied = |why: String| {
            Err(Refusal::new(
                "PERMISSION_DENIED",
                format!("'{operation}' on '{name}' {why}"),
            ))
        };
        let roles = actor
            .map(|actor| actor.roles.as_slice())
            .unwrap_or_default();
        let action = matches!(operation, "create" | "update" | "delete")
            .then(|| entity.actions.get(operation))
            .flatten();
        if let Some(required) = action.and_then(|action| action.gate.roles.as_ref()) {
            if !roles.iter().any(|role| required.contains(role)) {
                return denied(format!("requires one of [{}]", required.join(", ")));
            }
        }
        let Some(permission) = entity.permissions.get(operation) else {
            return Ok(());
        };
        let record = record.map(|record| self.decoded(entity, record));
        self.granted(
            permission,
            &format!("'{operation}' on '{name}'"),
            actor,
            record.as_ref(),
        )
    }

    /// Whether an actor may `read` a field, or set it in a `create` or an `update` (ADR-0076). It
    /// narrows what [`Engine::can_operate`] answers for the record, so ask that first. A field that
    /// says nothing is up to its entity.
    ///
    /// # Errors
    ///
    /// `PERMISSION_DENIED`, or `PERMISSION_NEEDS_RECORD` when the answer depends on the record and
    /// none was given.
    pub fn can_use_field(
        &self,
        entity: &str,
        field: &str,
        operation: &str,
        actor: Option<&Actor>,
        record: Option<&Record>,
    ) -> Result<(), Refusal> {
        let declared = self.entity(entity)?;
        let record = record.map(|record| self.decoded(declared, record));
        self.field_granted(entity, field, operation, actor, record.as_ref())
    }

    /// The fields that an actor may not read of a record, of those it may read. Without a record,
    /// the ones that it may not read of every record.
    ///
    /// # Errors
    ///
    /// `UNKNOWN_ENTITY` for an entity the model does not have.
    pub fn hidden_fields(
        &self,
        entity: &str,
        actor: Option<&Actor>,
        record: Option<&Record>,
    ) -> Result<Vec<&str>, Refusal> {
        let declared = self.entity(entity)?;
        let record = record.map(|record| self.decoded(declared, record));
        self.hidden(entity, actor, record.as_ref())
    }

    /// A record as an actor may read it: without the fields that [`Engine::hidden_fields`] names.
    ///
    /// # Errors
    ///
    /// `UNKNOWN_ENTITY` for an entity the model does not have.
    pub fn visible_record(
        &self,
        entity: &str,
        record: &Record,
        actor: Option<&Actor>,
    ) -> Result<Record, Refusal> {
        let hidden = self.hidden_fields(entity, actor, Some(record))?;
        let mut visible = record.clone();
        visible.retain(|name, _| !hidden.contains(&name.as_str()));
        Ok(visible)
    }

    fn hidden(
        &self,
        entity: &str,
        actor: Option<&Actor>,
        record: Option<&Value>,
    ) -> Result<Vec<&str>, Refusal> {
        let names = self.entity(entity)?.fields.keys().map(String::as_str);
        Ok(names
            .filter(|field| {
                self.field_granted(entity, field, "read", actor, record)
                    .is_err()
            })
            .collect())
    }

    fn field_granted(
        &self,
        entity: &str,
        field: &str,
        operation: &str,
        actor: Option<&Actor>,
        record: Option<&Value>,
    ) -> Result<(), Refusal> {
        let declared = self.entity(entity)?.fields.get(field);
        match declared.and_then(|field| field.permissions.get(operation)) {
            None => Ok(()),
            Some(permission) => {
                let what = format!("'{operation}' of '{entity}.{field}'");
                self.granted(permission, &what, actor, record)
            }
        }
    }

    /// Whether a permission grants an actor what `what` names, of a decoded record.
    fn granted(
        &self,
        permission: &Permission,
        what: &str,
        actor: Option<&Actor>,
        record: Option<&Value>,
    ) -> Result<(), Refusal> {
        let denied = |why: String| Err(Refusal::new("PERMISSION_DENIED", format!("{what} {why}")));
        let roles = actor
            .map(|actor| actor.roles.as_slice())
            .unwrap_or_default();
        let grants = match permission {
            Permission::Unknown => {
                return denied("has a permission this engine cannot read".into())
            }
            Permission::Roles(allowed) if allowed.is_empty() => {
                return denied("is granted to no role".into())
            }
            Permission::Roles(allowed) if roles.iter().any(|role| allowed.contains(role)) => {
                return Ok(())
            }
            Permission::Roles(allowed) => {
                return denied(format!("requires one of [{}]", allowed.join(", ")))
            }
            Permission::ByRole(grants) => grants,
        };
        let held: Vec<&Grant> = roles.iter().filter_map(|role| grants.get(role)).collect();
        if held.iter().any(|grant| matches!(grant, Grant::Always)) {
            return Ok(());
        }
        let conditions = held.iter().filter_map(|grant| match grant {
            Grant::When(condition) => Some(condition),
            _ => None,
        });
        let mut conditions = conditions.peekable();
        if conditions.peek().is_some() {
            let Some(record) = record else {
                let message = format!("{what} is granted to this actor only under a condition");
                return Err(Refusal::new("PERMISSION_NEEDS_RECORD", message));
            };
            let actor = actor.map_or(Value::Null, Actor::to_value);
            let names = [("actor", &actor)];
            // A condition that cannot be evaluated grants nothing.
            let holds =
                |condition| holds(condition, &self.tables(None).scope(record, &names)) == Ok(true);
            if conditions.any(holds) {
                return Ok(());
            }
        }
        let granted = grants
            .iter()
            .filter(|(_, grant)| !matches!(grant, Grant::Never))
            .map(|(role, _)| role.as_str());
        denied(format!(
            "requires one of [{}]",
            granted.collect::<Vec<_>>().join(", ")
        ))
    }

    /// What of an input from outside a caller may write, to create a record or to change `existing`.
    ///
    /// Validate the answer, or `existing` with the answer over it, and not the input: the tenant, the
    /// state a workflow moves and what the store keeps are never the caller's to set.
    ///
    /// # Errors
    ///
    /// `PERMISSION_DENIED` for a record of another tenant, or with a violation for each field that
    /// this actor may not set, and `INPUT_INVALID`, with a violation for each field, for one that no
    /// caller can set or that the entity does not have.
    pub fn accept_write(
        &self,
        entity: &str,
        input: &Record,
        existing: Option<&Record>,
        actor: Option<&Actor>,
    ) -> Result<Record, Refusal> {
        let entity_name = entity;
        let entity = self.entity(entity)?;
        let tenant = actor.and_then(|actor| actor.tenant_id.as_deref());
        let input = self.decoded(entity, input);
        let existing = existing.map(|existing| self.decoded(entity, existing));
        let stored = |name: &str| {
            existing
                .as_ref()
                .and_then(Value::as_map)
                .and_then(|map| map.get(name))
        };
        let tenant_field = self.tenant_field(entity);
        let state_field = entity
            .workflow
            .as_ref()
            .map(|workflow| workflow.field.as_str());

        let hidden = match &existing {
            None => Vec::new(),
            existing => self.hidden(entity_name, actor, existing.as_ref())?,
        };

        let mut accepted = Map::new();
        let mut violations = Vec::new();
        for (name, value) in input.as_map().into_iter().flatten() {
            // Dropping the value of a field that the actor may not read would confirm a guess.
            if !hidden.contains(&name.as_str())
                && stored(name).is_some_and(|stored| stored == value)
            {
                continue;
            }
            let mut refuse = |code: &'static str, problem: String| {
                violations.push(Violation::new(
                    code,
                    Some(name),
                    format!("Field '{name}' {problem}"),
                ));
            };
            if [
                tenant_field,
                "tenantId",
                "tenant_id",
                &snake_case(tenant_field),
            ]
            .contains(&name.as_str())
            {
                if value.is_blank() || (tenant.is_some() && value.as_str() == tenant) {
                    continue;
                }
                let message = match existing {
                    Some(_) => "A record cannot change its tenant scope.",
                    None => "A record belongs to the tenant of the request that creates it.",
                };
                return Err(Refusal::new("PERMISSION_DENIED", message));
            }
            if Some(name.as_str()) == state_field {
                let starts = entity.starting_states();
                let has_none = stored(name).unwrap_or(&NULL).is_blank();
                if value.is_blank() && has_none {
                    continue;
                }
                if has_none && (starts.is_empty() || starts.contains(&value.text())) {
                    accepted.insert(name.clone(), value.clone());
                } else if existing.is_some() {
                    refuse(
                        "READ_ONLY_FIELD",
                        "is moved by the workflow: run a transition instead of writing it".into(),
                    );
                } else {
                    let starts = starts.join("' or '");
                    refuse(
                        "READ_ONLY_FIELD",
                        format!("is moved by the workflow: a new record starts at '{starts}'"),
                    );
                }
            } else if *name == entity.key {
                match &existing {
                    None => {
                        accepted.insert(name.clone(), value.clone());
                    }
                    Some(record) => {
                        let key = stored(name)
                            .filter(|key| !key.is_null())
                            .unwrap_or(record.get("id"));
                        if !value.is_blank() && (key.is_null() || value.text() != key.text()) {
                            refuse(
                                "READ_ONLY_FIELD",
                                "is the key of the record and cannot change".into(),
                            );
                        }
                    }
                }
            } else if let Some(field) = entity.fields.get(name) {
                if !field.system {
                    accepted.insert(name.clone(), value.clone());
                }
            } else if !STORE_OWNED.contains(&name.as_str()) && name != "id" {
                // A misspelt field is not lost in silence.
                refuse("UNKNOWN_FIELD", "is not a field of this entity".into());
            }
        }
        if !violations.is_empty() {
            return Err(Refusal {
                violations,
                ..Refusal::new(
                    "INPUT_INVALID",
                    "The record sets fields a caller cannot set",
                )
            });
        }
        // A condition asks the record to be stored in a create, and the stored one in an update.
        let operation = if existing.is_some() {
            "update"
        } else {
            "create"
        };
        let record = existing.unwrap_or_else(|| {
            let mut record = accepted.clone();
            if let Some(tenant) = tenant {
                record.insert(tenant_field.to_owned(), tenant.into());
            }
            Value::Map(record)
        });
        for name in accepted.keys() {
            let granted = self.field_granted(entity_name, name, operation, actor, Some(&record));
            if let Err(refusal) = granted {
                violations.push(Violation::new(
                    "PERMISSION_DENIED",
                    Some(name),
                    refusal.message,
                ));
            }
        }
        if violations.is_empty() {
            return Ok(to_record(&Value::Map(accepted)));
        }
        Err(Refusal {
            violations,
            ..Refusal::new(
                "PERMISSION_DENIED",
                "The record sets fields that this actor may not set",
            )
        })
    }

    pub(crate) fn is_of_tenant(&self, entity: &Entity) -> bool {
        self.model.tenant_field.is_some()
            || entity.fields.contains_key("tenantId")
            || entity.traits.iter().any(|name| name == "std:tenantScoped")
    }

    pub(crate) fn tenant_field<'e>(&'e self, entity: &Entity) -> &'e str {
        match &self.model.tenant_field {
            Some(field) if !entity.fields.contains_key("tenantId") => field,
            _ => "tenantId",
        }
    }
}

impl Entity {
    /// The states a record may be created in: the first of the workflow, or the field's own default.
    fn starting_states(&self) -> Vec<String> {
        let Some(workflow) = &self.workflow else {
            return Vec::new();
        };
        let default = self
            .fields
            .get(&workflow.field)
            .and_then(|field| match &field.default {
                Some(
                    super::model::Default::Literal(value)
                    | super::model::Default::Computed(_, value),
                ) => value.as_str(),
                None => None,
            });
        let mut states: Vec<String> = workflow
            .initial
            .iter()
            .cloned()
            .chain(default.map(String::from))
            .collect();
        states.retain(|state| !state.is_empty());
        states.dedup();
        states
    }
}

fn snake_case(name: &str) -> String {
    let mut snake = String::new();
    let mut follows_small = false;
    for c in name.chars() {
        if c.is_ascii_uppercase() && follows_small {
            snake.push('_');
        }
        follows_small = c.is_ascii_lowercase() || c.is_ascii_digit();
        snake.push(c.to_ascii_lowercase());
    }
    snake
}

// ---------------------------------------------------------------------------
// Conditions on a record
// ---------------------------------------------------------------------------

/// Refuses a filter with a part the engine does not have, when the model loads. Found only when a
/// record is read, it would go unseen for as long as there are none.
pub(crate) fn check_filter(filter: &Value) -> Result<(), String> {
    let (operator, operands) = match filter {
        Value::Bool(_) => return Ok(()),
        Value::List(parts) => match parts.split_first() {
            Some((Value::String(operator), operands)) => (operator.as_str(), operands),
            _ => return Err("is no condition".into()),
        },
        _ => return Err("is not compiled".into()),
    };
    match (operator, operands.len()) {
        ("and" | "or", _) => operands.iter().try_for_each(check_filter),
        ("not", 1) => check_filter(&operands[0]),
        ("get", 1..) => check_operand(filter),
        ("==" | "!=" | "<>" | "<" | "<=" | ">" | ">=" | "in", 2) | ("is_null", 1) => {
            operands.iter().try_for_each(check_operand)
        }
        _ => Err(format!(
            "has the condition '{operator}', which is not supported"
        )),
    }
}

fn check_operand(operand: &Value) -> Result<(), String> {
    let Value::List(parts) = operand else {
        return Ok(());
    };
    match parts.split_first() {
        Some((Value::String(tag), path)) if tag == "get" && !path.is_empty() => {
            let is_text = path.iter().all(|name| name.as_str().is_some());
            is_text
                .then_some(())
                .ok_or_else(|| "names a field by something else than a text".into())
        }
        Some((Value::String(tag), [_])) if tag == "literal" => Ok(()),
        Some((Value::String(tag), [Value::String(_)])) if tag == "actor" => Ok(()),
        Some((Value::String(tag), [])) if tag == "now" => Ok(()),
        _ => Err("compares something that is no field, literal, actor or time".into()),
    }
}

fn matches(filter: &Value, record: &Value, actor: &Value) -> bool {
    let Value::List(parts) = filter else {
        return filter.is_truthy();
    };
    let of = |index: usize| parts.get(index).unwrap_or(&NULL);
    let value = |index: usize| operand(of(index), record, actor);
    let order = || value(1).order(&value(2));
    match of(0).as_str().unwrap_or_default() {
        "and" => parts[1..].iter().all(|part| matches(part, record, actor)),
        "or" => parts[1..].iter().any(|part| matches(part, record, actor)),
        "not" => !matches(of(1), record, actor),
        "get" => operand(filter, record, actor).is_truthy(),
        "==" => {
            let (left, right) = (value(1), value(2));
            let is_false = |value: &Value| matches!(value, Value::Bool(false));
            // A flag that was never set is not set. What the actor does not have equals nothing.
            let unset =
                (is_false(&left) && right.is_null()) || (is_false(&right) && left.is_null());
            let of_actor = |index: usize| {
                of(index)
                    .as_list()
                    .and_then(<[Value]>::first)
                    .is_some_and(|tag| tag.as_str() == Some("actor"))
            };
            let unknown = (of_actor(1) && left.is_null()) || (of_actor(2) && right.is_null());
            !unknown && (unset || left == right)
        }
        "!=" | "<>" => value(1) != value(2),
        "<" => order() == Some(Ordering::Less),
        "<=" => order().is_some_and(Ordering::is_le),
        ">" => order() == Some(Ordering::Greater),
        ">=" => order().is_some_and(Ordering::is_ge),
        "in" => {
            let member = value(1);
            !member.is_null()
                && value(2)
                    .as_list()
                    .is_some_and(|items| items.contains(&member))
        }
        "is_null" => value(1).is_null(),
        _ => false,
    }
}

fn operand(node: &Value, record: &Value, actor: &Value) -> Value {
    let Value::List(parts) = node else {
        return node.clone();
    };
    let first = parts.get(1).unwrap_or(&NULL);
    match parts[0].as_str() {
        Some("get") => parts[1..]
            .iter()
            .fold(record, |held, name| {
                held.get(name.as_str().unwrap_or_default())
            })
            .clone(),
        Some("actor") => first
            .as_str()
            .unwrap_or_default()
            .split('.')
            .fold(actor, |held, name| held.get(name))
            .clone(),
        Some("now") => Value::String(crate::temporal::clock()),
        _ => first.clone(),
    }
}
