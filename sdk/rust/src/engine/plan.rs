//! What an operation does to a record (`spec/semantics/workflow.md`, `spec/semantics/actions.md`).

use super::cell::Cell;
use super::model::{Emit, Entity, Gate, Guard, Timer, Transition, Workflow};
use super::{
    to_record, Actor, Available, CloudEvent, Effect, Engine, Execution, Operation, OperationKind,
    Refusal, Tables,
};
use crate::error::EvalError;
use crate::eval::{holds, Scope};
use crate::temporal;
use crate::value::{map_from_json, Map, Value, NULL};
use serde_json::json;

/// An operation as it runs. Nothing outside it changes, so a refusal half way leaves nothing behind.
pub(crate) struct Run<'e> {
    pub(crate) engine: &'e Engine,
    pub(crate) entity: &'e Entity,
    pub(crate) entity_name: &'e str,
    pub(crate) operation: &'e str,
    /// The record as the statements before have left it.
    pub(crate) record: Value,
    pub(crate) now: String,
    pub(crate) effects: Vec<Effect>,
    events: Vec<CloudEvent>,
    input: Value,
    pub(crate) actor: Value,
    pub(crate) tenant: Option<String>,
}

impl Run<'_> {
    /// The value of a cell, with the record, the input, the actor and the time in reach.
    pub(crate) fn resolve(&self, cell: &Cell) -> Result<Value, EvalError> {
        self.resolve_on(cell, &self.record)
    }

    fn resolve_on(&self, cell: &Cell, record: &Value) -> Result<Value, EvalError> {
        let now = self.now.as_str().into();
        let names = [
            ("input", &self.input),
            ("actor", &self.actor),
            ("now", &now),
        ];
        cell.resolve(&self.engine.tables(Some(&self.now)).scope(record, &names))
    }

    /// Raises an event, whose data is of the record and the time alone.
    pub(crate) fn emit(&mut self, emit: &Emit) -> Result<(), EvalError> {
        let now = self.now.as_str().into();
        let tables = self.engine.tables(Some(&self.now));
        let data = emit
            .data
            .resolve(&tables.scope(&self.record, &[("now", &now)]))?;
        let id = self.record.get("id");
        let event = CloudEvent {
            specversion: "1.0".into(),
            id: super::event_id(),
            source: format!("kerangka/{}/{}", self.engine.model.app, self.entity_name),
            name: emit.event.clone(),
            kind: emit.event.clone(),
            time: self.now.clone(),
            datacontenttype: "application/json".into(),
            data: data.to_json(),
            subject: (!id.is_null()).then(|| id.text()),
            tenantid: self.tenant.clone(),
        };
        self.events.push(event.clone());
        self.effects.push(Effect::Emit { event });
        Ok(())
    }

    /// Cancels what waited for the state that is left, and schedules what waits for the one entered.
    fn reschedule(
        &mut self,
        workflow: &Workflow,
        left: &Value,
        entered: &Value,
    ) -> Result<(), Refusal> {
        let id = match self.record.get("id") {
            Value::Null => self.record.get("_id").as_key(),
            id => id.as_key(),
        };
        let entity = self.entity_name;
        let tasks = |state: &Value| {
            let state = state.as_str().map(String::from);
            workflow
                .tasks
                .iter()
                .filter(move |task| Some(&task.state) == state.as_ref())
        };
        let timed = |state: &Value| {
            let state = state.clone();
            let starts = move |transition: &Transition| {
                !state.is_blank() && transition.from.contains(&state)
            };
            workflow
                .transitions
                .iter()
                .filter_map(move |(name, transition)| {
                    transition
                        .timer
                        .as_ref()
                        .filter(|_| starts(transition))
                        .map(|timer| (name, timer))
                })
        };
        let cancelled = tasks(left)
            .map(|task| &task.on_overdue)
            .chain(timed(left).map(|(name, _)| name));
        for name in cancelled {
            self.effects.push(Effect::CancelTimer {
                target: id.clone(),
                action: format!("{entity}.{name}"),
            });
        }

        let mut timers = Vec::new();
        for task in tasks(entered) {
            timers.push((&task.on_overdue, task.due.after(&self.now)?));
        }
        for (name, timer) in timed(entered) {
            if let Some(at) = self.moment_of(timer, name)? {
                timers.push((name, at));
            }
        }
        for (name, at) in timers {
            self.effects.push(Effect::Timer {
                at,
                action: format!("{entity}.{name}"),
                target: id.clone(),
                payload: json!({ "entity": entity, "id": id, "transition": name }),
            });
        }
        Ok(())
    }

    /// When a timer goes off. An empty field asks for no timer.
    pub(crate) fn moment_of(&self, timer: &Timer, name: &str) -> Result<Option<String>, Refusal> {
        let field = match timer {
            Timer::After(duration) => return Ok(Some(duration.after(&self.now)?)),
            Timer::At(field) => field,
        };
        let held = self.record.get(field);
        if held.is_blank() {
            return Ok(None);
        }
        temporal::normalize(&held.text()).map(Some).map_err(|_| {
            let message = format!("'{field}' of '{name}' holds no date");
            Refusal::new("TIMER_INVALID", message)
        })
    }
}

/// A transition or an action of an entity.
#[derive(Clone, Copy)]
enum Declared<'e> {
    Transition(&'e Workflow, &'e Transition),
    Action(&'e super::model::Action),
}

impl<'e> Declared<'e> {
    fn gate(self) -> &'e Gate {
        match self {
            Declared::Transition(_, transition) => &transition.gate,
            Declared::Action(action) => &action.gate,
        }
    }
}

/// An operation with everything it reads in the form the engine computes with.
struct Request<'e> {
    entity: &'e Entity,
    declared: Declared<'e>,
    record: Value,
    input: Value,
    actor: Value,
    now: String,
}

impl Engine {
    /// Runs an operation: who may, from which state, under which condition, and then what it does.
    ///
    /// Nothing is stored and nothing is sent. The answer says what the caller has to do, in one
    /// transaction: store the record and act on the effects.
    ///
    /// ```
    /// # fn main() -> Result<(), Box<dyn std::error::Error>> {
    /// use kerangka::{Actor, Engine, Operation};
    ///
    /// let engine = Engine::load(r#"{
    ///   "app": "sales",
    ///   "entities": { "Order": {
    ///     "fields": { "status": { "type": "string" }, "total": { "type": "decimal", "scale": 2 } },
    ///     "workflow": { "field": "status", "transitions": {
    ///       "approve": {
    ///         "from": "draft", "to": "approved", "roles": ["manager"],
    ///         "when": { "$expr": ">", "args": [{ "$bind": "total" }, { "literal": 0 }] }
    ///       }
    ///     } }
    ///   } }
    /// }"#)?;
    ///
    /// let order = kerangka::record(&serde_json::json!({ "status": "draft", "total": "12.50" }))?;
    /// let manager = Actor::new("u-1").role("manager");
    /// let done = engine.run(Operation::new("Order", "approve", &order).actor(&manager))?;
    /// assert_eq!(done.record["status"], "approved");
    ///
    /// let refused = engine.run(Operation::new("Order", "approve", &order)).unwrap_err();
    /// assert_eq!(refused.code, "PERMISSION_DENIED");
    /// # Ok(()) }
    /// ```
    ///
    /// # Errors
    ///
    /// A [`Refusal`] with the code of what does not allow the operation.
    pub fn run(&self, operation: Operation<'_>) -> Result<Execution, Refusal> {
        let request = self.request(&operation)?;
        self.permitted(&operation, &request)?;
        let working = self.computed(request.entity, request.record.clone(), Some(&request.now))?;
        self.guarded(&operation, &request, &working)?;
        if let Declared::Action(action) = request.declared {
            self.check_input(&action.input, &request.input, &request.now)?;
        }

        let Request {
            entity,
            declared,
            record: before,
            input,
            actor,
            now,
        } = request;
        let mut run = Run {
            engine: self,
            entity,
            entity_name: operation.entity,
            operation: operation.name,
            record: working,
            now,
            effects: Vec::new(),
            events: Vec::new(),
            input,
            actor,
            tenant: operation.actor.and_then(|actor| actor.tenant_id.clone()),
        };
        let emits = match declared {
            Declared::Transition(workflow, transition) => {
                let entered = transition.to.as_deref().map_or(Value::Null, Value::from);
                if transition.to.is_some() {
                    run.record.set(&workflow.field, entered.clone());
                }
                run.reschedule(workflow, before.get(&workflow.field), &entered)?;
                run.apply(&transition.statements, 0)?;
                &transition.emits
            }
            Declared::Action(action) => {
                // Every cell of `run` reads the record as it was before the first of them.
                let working = run.record.clone();
                for (field, cell) in &action.run {
                    let value = run.resolve_on(cell, &working)?;
                    run.record.set(field, value);
                }
                run.apply(&action.statements, 0)?;
                &action.emits
            }
        };
        emits.iter().try_for_each(|emit| run.emit(emit))?;

        let Run {
            record,
            events,
            mut effects,
            now,
            ..
        } = run;
        let after = self.computed(entity, record, Some(&now))?;
        self.check_changes(entity, &before, &after, &now)?;
        let changed = after
            .as_map()
            .into_iter()
            .flatten()
            .filter(|(name, value)| before.get(name) != *value);
        let patch: Map = changed
            .map(|(name, value)| (name.clone(), value.clone()))
            .collect();
        let record = to_record(&after);
        effects.push(Effect::Persist {
            entity: operation.entity.into(),
            record: record.clone(),
        });
        Ok(Execution {
            record,
            patch: crate::value::map_to_json(&patch),
            events,
            effects,
        })
    }

    /// Whether an operation would be allowed: the actor's role, the state of the record, the guard.
    ///
    /// # Errors
    ///
    /// The [`Refusal`] that [`Engine::run`] would answer with before it changes anything.
    pub fn can(&self, operation: Operation<'_>) -> Result<(), Refusal> {
        let request = self.request(&operation)?;
        self.permitted(&operation, &request)?;
        if request.declared.gate().when.is_none() {
            return Ok(());
        }
        let working = self.computed(request.entity, request.record.clone(), Some(&request.now))?;
        self.guarded(&operation, &request, &working)
    }

    /// The transitions and actions that an actor may run on a record now, in the order of the model.
    pub fn available(
        &self,
        entity: &str,
        record: &super::Record,
        actor: Option<&Actor>,
        now: Option<&str>,
    ) -> Vec<Available> {
        let Some(declared) = self.model.entities.get(entity) else {
            return Vec::new();
        };
        let transitions = declared
            .workflow
            .iter()
            .flat_map(|workflow| &workflow.transitions);
        let transitions = transitions.map(|(name, transition)| Available {
            name: name.clone(),
            kind: OperationKind::Transition,
            label: transition.label.clone().unwrap_or_else(|| name.clone()),
            to: transition.to.clone(),
        });
        let actions = declared.actions.iter().map(|(name, action)| Available {
            name: name.clone(),
            kind: OperationKind::Action,
            label: action.label.clone().unwrap_or_else(|| name.clone()),
            to: None,
        });
        let allowed = |found: &Available| {
            self.can(Operation {
                entity,
                name: &found.name,
                record,
                input: None,
                actor,
                now,
            })
            .is_ok()
        };
        transitions.chain(actions).filter(allowed).collect()
    }

    fn request(&self, operation: &Operation<'_>) -> Result<Request<'_>, Refusal> {
        let entity = self.entity(operation.entity)?;
        let name = operation.name;
        let transition = entity.workflow.as_ref().and_then(|workflow| {
            Some(Declared::Transition(
                workflow,
                workflow.transitions.get(name)?,
            ))
        });
        let declared = transition
            .or_else(|| entity.actions.get(name).map(Declared::Action))
            .ok_or_else(|| {
                let message = format!(
                    "Operation '{name}' is neither an action nor a transition on '{}'",
                    operation.entity
                );
                Refusal::new("UNKNOWN_OPERATION", message)
            })?;
        let mut input = operation.input.map(map_from_json).unwrap_or_default();
        if let Declared::Action(action) = declared {
            self.decode(&action.input, &mut input, 0);
        }
        Ok(Request {
            entity,
            declared,
            record: self.decoded(entity, operation.record),
            input: Value::Map(input),
            actor: operation.actor.map_or(Value::Null, Actor::to_value),
            now: operation
                .now
                .map_or_else(|| Ok(temporal::clock()), temporal::normalize)?,
        })
    }

    /// Whether the actor has a role of the operation and the record is in a state it starts from.
    fn permitted(&self, operation: &Operation<'_>, request: &Request<'_>) -> Result<(), Refusal> {
        let held = operation.actor.map(|actor| actor.roles.as_slice());
        let held = held.unwrap_or_default();
        let required = request.declared.gate().roles.as_ref();
        if required.is_some_and(|required| !held.iter().any(|role| required.contains(role))) {
            return Err(Refusal::new(
                "PERMISSION_DENIED",
                "Actor lacks required role",
            ));
        }
        // An action with the name of an operation is that operation, so `permissions` say too
        // (ADR-0064).
        if matches!(request.declared, Declared::Action(_))
            && matches!(operation.name, "create" | "update" | "delete")
        {
            self.can_operate(
                operation.entity,
                operation.name,
                operation.actor,
                Some(operation.record),
            )?;
        }
        if let Declared::Transition(workflow, transition) = request.declared {
            let state = request.record.get(&workflow.field);
            if !transition.from.contains(state) {
                let message = format!(
                    "Cannot transition '{}' from current state '{}'",
                    operation.name,
                    state.text()
                );
                return Err(Refusal::new("INVALID_STATE_TRANSITION", message));
            }
        }
        Ok(())
    }

    fn guarded(
        &self,
        operation: &Operation<'_>,
        request: &Request<'_>,
        working: &Value,
    ) -> Result<(), Refusal> {
        let expr = match &request.declared.gate().when {
            None => return Ok(()),
            Some(Guard::Compiled(expr)) => expr,
            Some(Guard::Source) => {
                let message = format!(
                    "The guard of '{}' is not a compiled expression",
                    operation.name
                );
                return Err(Refusal::new("GUARD_UNSUPPORTED", message));
            }
        };
        let now = request.now.as_str().into();
        let names = [
            ("input", &request.input),
            ("actor", &request.actor),
            ("now", &now),
        ];
        match holds(
            expr,
            &self.tables(Some(&request.now)).scope(working, &names),
        ) {
            Ok(true) => Ok(()),
            Ok(false) => Err(Refusal::new(
                "GUARD_FAILED",
                "Guard condition evaluated to false",
            )),
            Err(error) if error.undecided => Err(error.into()),
            Err(error) => Err(Refusal::new(
                "GUARD_FAILED",
                format!("Guard evaluation error: {error}"),
            )),
        }
    }

    /// Whether the fields an operation changed can hold their new values, and the invariants hold.
    ///
    /// A field it left alone is not checked again, so a record that is older than a constraint can
    /// still move through its workflow. An invariant of a row is one of the record, and is.
    fn check_changes(
        &self,
        entity: &Entity,
        before: &Value,
        after: &Value,
        now: &str,
    ) -> Result<(), Refusal> {
        let mut found = Vec::new();
        for (name, field) in &entity.fields {
            if before.get(name) != after.get(name) {
                self.check_field(field, after.get(name), name, &mut found, 0, Some(now));
            }
        }
        if found.is_empty() {
            self.check_row_invariants(entity, after, now, &mut found);
            self.check_invariants(entity, after, Some(now), &mut found);
        }
        found
            .into_iter()
            .next()
            .map_or(Ok(()), |first| Err(first.into()))
    }
}

impl<'e> Tables<'e> {
    /// The scope of an expression about a record, with the names it is given besides.
    pub(crate) fn scope<'v>(
        &'v self,
        record: &'v Value,
        names: &'v [(&'v str, &'v Value)],
    ) -> Scope<'v> {
        Scope {
            names,
            fields: None,
            record: Some(record),
            functions: Some(self),
            row: None,
        }
    }
}

impl Value {
    /// The key of a record as the text it is addressed by, and an empty one when it has none.
    pub(crate) fn as_key(&self) -> String {
        if self == &NULL {
            String::new()
        } else {
            self.text()
        }
    }
}
