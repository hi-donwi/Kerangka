//! The statements of a transition's `then` and an action's `do` (`spec/semantics/cells.md`, section 5).

use super::cell::Cell;
use super::model::{Emit, Part, Timer};
use super::plan::Run;
use super::{Effect, Refusal};
use crate::error::{EvalError, ModelError};
use crate::value::{Map, Value};

/// How deep `if` and `transition` statements may nest.
const MAX_DEPTH: usize = 8;

#[derive(Debug)]
pub(crate) enum Statement {
    If {
        condition: Cell,
        then: Vec<Statement>,
        otherwise: Vec<Statement>,
    },
    Set(Vec<(String, Cell)>),
    Append(Vec<(String, Cell)>),
    Remove(Vec<(String, Cell)>),
    Create {
        entity: Option<String>,
        values: Vec<(String, Cell)>,
    },
    Transition(String),
    Emit(Emit),
    Call {
        extension: String,
        input: Cell,
    },
    Fail {
        code: String,
        message: String,
    },
    Timer {
        timer: Timer,
        action: Option<String>,
        payload: Option<Value>,
    },
    /// A statement the engine does not have. It refuses the operation that reaches it.
    Unknown(String),
}

impl Statement {
    pub(crate) fn read_all(part: &Part<'_>, key: &str) -> Result<Vec<Self>, ModelError> {
        part.items(key, Statement::read)
    }

    fn read(part: Part<'_>) -> Result<Self, ModelError> {
        let cells = |key| {
            part.get(key)
                .filter(|part| part.value.as_map().is_some())
                .map(|part| part.cells())
        };
        if let Some(condition) = part.get("if") {
            return Ok(Statement::If {
                condition: condition.cell()?,
                then: Statement::read_all(&part, "then")?,
                otherwise: Statement::read_all(&part, "else")?,
            });
        }
        if let Some(cells) = cells("set") {
            return cells.map(Statement::Set);
        }
        if let Some(cells) = cells("append") {
            return cells.map(Statement::Append);
        }
        if let Some(cells) = cells("remove") {
            return cells.map(Statement::Remove);
        }
        if let Some(create) = part
            .get("create")
            .filter(|part| part.value.as_map().is_some())
        {
            let values = create
                .get("values")
                .map_or(Ok(Vec::new()), |values| values.cells())?;
            return Ok(Statement::Create {
                entity: create.text_of("entity")?,
                values,
            });
        }
        if let Some(name) = part.value.get("transition").as_str() {
            return Ok(Statement::Transition(name.into()));
        }
        let cell_of = |keys: [&str; 2], absent: Cell| {
            let declared = keys.iter().find_map(|key| part.get(key));
            declared.map_or(Ok(absent), |part| part.cell())
        };
        if let Some(emit) = part.get("emit") {
            let event = emit
                .value
                .as_str()
                .or_else(|| emit.value.get("event").as_str());
            let event = event.ok_or_else(|| emit.invalid("names no event"))?.into();
            return Ok(Statement::Emit(Emit {
                event,
                data: cell_of(["data", "data"], Cell::Literal(Value::Null))?,
            }));
        }
        if let Some(call) = part.get("call") {
            let input = cell_of(["with", "input"], Cell::Map(Vec::new()))?;
            return Ok(Statement::Call {
                extension: call.text()?,
                input,
            });
        }
        if let Some(fail) = part.get("fail") {
            let code = fail.text_of("code")?;
            let message = fail.text_of("message")?.or_else(|| code.clone());
            return Ok(Statement::Fail {
                code: code.unwrap_or_else(|| "ACTION_FAILED".into()),
                message: message.unwrap_or_else(|| "Action failed".into()),
            });
        }
        if let Some(timer) = Timer::read(&part)? {
            return Ok(Statement::Timer {
                timer,
                action: part.text_of("action")?,
                payload: part.get("payload").map(|payload| payload.value.clone()),
            });
        }
        let keys = part
            .value
            .as_map()
            .map(|map| map.keys().cloned().collect::<Vec<_>>().join(", "));
        Ok(Statement::Unknown(
            keys.unwrap_or_else(|| part.value.text()),
        ))
    }
}

impl<'e> Run<'e> {
    /// Applies statements in order, each seeing what the ones before it changed.
    pub(crate) fn apply(
        &mut self,
        statements: &'e [Statement],
        depth: usize,
    ) -> Result<(), Refusal> {
        if depth > MAX_DEPTH && !statements.is_empty() {
            return Err(Refusal::new(
                "STATEMENT_TOO_DEEP",
                "Statement nesting is too deep",
            ));
        }
        statements
            .iter()
            .try_for_each(|statement| self.apply_one(statement, depth))
    }

    fn apply_one(&mut self, statement: &'e Statement, depth: usize) -> Result<(), Refusal> {
        match statement {
            Statement::If {
                condition,
                then,
                otherwise,
            } => match self.resolve(condition)? {
                Value::Bool(true) => self.apply(then, depth + 1)?,
                Value::Bool(false) | Value::Null => self.apply(otherwise, depth + 1)?,
                // A condition that says neither takes no branch.
                other => {
                    let message = format!(
                        "Branch condition did not evaluate to a boolean: {}",
                        other.to_json()
                    );
                    return Err(Refusal::new("IF_INDETERMINATE", message));
                }
            },
            Statement::Set(cells) => {
                for (field, cell) in cells {
                    let value = self.resolve(cell)?;
                    self.record.set(field, value);
                }
            }
            Statement::Append(cells) => {
                for (field, cell) in cells {
                    let value = self.resolve(cell)?;
                    let mut items = self.list(field);
                    items.push(value);
                    self.record.set(field, Value::List(items));
                }
            }
            Statement::Remove(cells) => {
                for (field, cell) in cells {
                    let value = self.resolve(cell)?;
                    let mut items = self.list(field);
                    items.retain(|item| !is_same_cell(item, &value));
                    self.record.set(field, Value::List(items));
                }
            }
            Statement::Create { entity, values } => {
                let name = entity.as_deref().unwrap_or_default();
                if name.is_empty() {
                    return Err(Refusal::new("CREATE_INVALID", "create requires an entity"));
                }
                let Some(created) = self.engine.model.entities.get(name) else {
                    let message = format!("create refers to unknown entity '{name}'");
                    return Err(Refusal::new("CREATE_UNKNOWN_ENTITY", message));
                };
                let value =
                    |(field, cell): &(String, Cell)| Ok((field.clone(), self.resolve(cell)?));
                let mut values = values
                    .iter()
                    .map(value)
                    .collect::<Result<Map, EvalError>>()?;
                if let Some(tenant) = self.tenant.as_deref().filter(|tenant| !tenant.is_empty()) {
                    let field = self.engine.tenant_field(created);
                    if self.engine.is_of_tenant(created)
                        && values.get(field).is_none_or(Value::is_blank)
                    {
                        values.insert(field.into(), tenant.into());
                    }
                }
                let now = Value::String(self.now.clone());
                let values =
                    self.engine
                        .with_defaults(created, Value::Map(values), &self.actor, &now);
                let record = self.engine.computed(created, values, Some(&self.now))?;
                if let Some(first) = self
                    .engine
                    .violations(created, &record, Some(&self.now))
                    .into_iter()
                    .next()
                {
                    return Err(first.into());
                }
                self.effects.push(Effect::Persist {
                    entity: name.into(),
                    record: super::to_record(&record),
                });
            }
            Statement::Transition(name) => {
                let workflow = self.entity.workflow.as_ref();
                let step =
                    workflow.and_then(|workflow| Some((workflow, workflow.transitions.get(name)?)));
                let Some((workflow, transition)) = step else {
                    let message = format!(
                        "Unknown transition '{name}' on entity '{}'",
                        self.entity_name
                    );
                    return Err(Refusal::new("TRANSITION_UNKNOWN", message));
                };
                if let Some(to) = &transition.to {
                    self.record.set(&workflow.field, to.as_str().into());
                }
                self.apply(&transition.statements, depth + 1)?;
            }
            Statement::Emit(emit) => self.emit(emit)?,
            Statement::Call { extension, input } => {
                let input = self.resolve(input)?.to_json();
                self.effects.push(Effect::Call {
                    extension: extension.clone(),
                    input,
                });
            }
            Statement::Fail { code, message } => {
                return Err(Refusal::new(code.clone(), message.clone()));
            }
            Statement::Timer {
                timer,
                action,
                payload,
            } => {
                let Some(at) = self.moment_of(timer, self.operation)? else {
                    return Ok(());
                };
                let action = action
                    .clone()
                    .unwrap_or_else(|| format!("{}.{}", self.entity_name, self.operation));
                let payload = payload.as_ref().map(Value::to_json);
                self.effects.push(Effect::Timer {
                    at,
                    action,
                    target: self.record.get("id").as_key(),
                    payload: payload.unwrap_or_else(
                        || serde_json::json!({ "entity": self.entity_name, "id": self.record.get("id").to_json() }),
                    ),
                });
            }
            Statement::Unknown(keys) => {
                return Err(Refusal::new(
                    "STATEMENT_UNKNOWN",
                    format!("Unknown statement: {keys}"),
                ));
            }
        }
        Ok(())
    }

    /// The items of a list field, of which one that holds no list has none.
    fn list(&self, field: &str) -> Vec<Value> {
        self.record
            .get(field)
            .as_list()
            .unwrap_or_default()
            .to_vec()
    }
}

/// Whether an item is the one a `remove` names: the same value, or one written the same.
fn is_same_cell(item: &Value, named: &Value) -> bool {
    let is_scalar = |value: &Value| !matches!(value, Value::Null | Value::List(_) | Value::Map(_));
    item == named || (is_scalar(item) && is_scalar(named) && item.text() == named.text())
}
