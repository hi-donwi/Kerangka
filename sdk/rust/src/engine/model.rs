//! A compiled model (KIR), read once into the form the engine runs.
//!
//! What the engine could not run is an error here. A guard that is still text, a duration that is
//! none, a role list that is no list: each would otherwise be a check that never happens.

use super::cell::{default_expression, Cell};
use super::decision::Decision;
use super::statement::Statement;
use crate::decimal::Numeric;
use crate::error::ModelError;
use crate::expr::Expr;
use crate::temporal::Duration;
use crate::value::{Map, Value};
use indexmap::IndexMap;

pub(crate) type Fields = IndexMap<String, Field>;

/// The models of a document.
#[derive(Debug, Default)]
pub(crate) struct Model {
    pub(crate) app: String,
    /// The time zone of the application, a name of the IANA database.
    pub(crate) timezone: String,
    pub(crate) entities: IndexMap<String, Entity>,
    /// Value types such as `Money`, which are held inside a record. Of each, the fields, the rules
    /// and the invariants are read.
    pub(crate) types: IndexMap<String, Entity>,
    pub(crate) decisions: IndexMap<String, Decision>,
    /// The field that holds the tenant, for a model of which every entity has one.
    pub(crate) tenant_field: Option<String>,
}

#[derive(Debug)]
pub(crate) struct Entity {
    pub(crate) key: String,
    pub(crate) embedded: bool,
    pub(crate) fields: Fields,
    /// The computed fields, each after those that it reads.
    pub(crate) computed: Vec<String>,
    pub(crate) rules: Vec<Rule>,
    pub(crate) invariants: Vec<Invariant>,
    pub(crate) workflow: Option<Workflow>,
    pub(crate) actions: IndexMap<String, Action>,
    pub(crate) permissions: IndexMap<String, Permission>,
    pub(crate) traits: Vec<String>,
    pub(crate) read_filter: Option<Value>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Kind {
    Text,
    Email,
    Url,
    Uuid,
    Int,
    Float,
    Decimal,
    Bool,
    Date,
    Moment,
    Time,
    Enum,
    List,
    /// The key of a record of another entity, or a row of an embedded one.
    Ref(String),
    /// A value type, an embedded entity, or a type the engine has no rule for.
    Named(String),
}

impl Kind {
    fn named(name: &str, target: Option<&str>) -> Self {
        match name {
            "string" | "text" => Kind::Text,
            "email" => Kind::Email,
            "url" => Kind::Url,
            "uuid" => Kind::Uuid,
            "int" | "integer" => Kind::Int,
            "float" | "number" | "double" => Kind::Float,
            "decimal" => Kind::Decimal,
            "bool" | "boolean" => Kind::Bool,
            "date" => Kind::Date,
            "datetime" | "instant" => Kind::Moment,
            "time" => Kind::Time,
            "enum" => Kind::Enum,
            "list" => Kind::List,
            "ref" => Kind::Ref(target.unwrap_or_default().into()),
            other => Kind::Named(other.into()),
        }
    }

    /// Whether a blank text is no value of this type, but a field that was left empty.
    pub(crate) fn blank_is_absent(&self) -> bool {
        !matches!(self, Kind::Text | Kind::List | Kind::Named(_))
    }
}

#[derive(Debug)]
pub(crate) struct Field {
    pub(crate) kind: Kind,
    pub(crate) required: bool,
    pub(crate) system: bool,
    pub(crate) min: Option<Numeric>,
    pub(crate) max: Option<Numeric>,
    pub(crate) values: Vec<String>,
    pub(crate) scale: Option<usize>,
    pub(crate) default: Option<Default>,
    pub(crate) compute: Option<Expr>,
    pub(crate) element: Option<Box<Field>>,
    /// Who may read it, and set it in a create or an update.
    pub(crate) permissions: IndexMap<String, Permission>,
    /// A field that is still its shorthand, so nothing but its type and scale is known.
    pub(crate) uncompiled: bool,
}

/// The value of a field a record is created without.
#[derive(Debug)]
pub(crate) enum Default {
    Literal(Value),
    /// `today()` or `actor.id`, and the text to hold when it has no value.
    Computed(Expr, Value),
}

#[derive(Debug)]
pub(crate) struct Rule {
    pub(crate) id: Option<String>,
    pub(crate) field: Option<String>,
    pub(crate) message: String,
    pub(crate) check: Periods<Check>,
}

#[derive(Debug)]
pub(crate) struct Check {
    pub(crate) expr: Expr,
    pub(crate) message: Option<String>,
}

#[derive(Debug)]
pub(crate) struct Invariant {
    pub(crate) id: Option<String>,
    pub(crate) message: String,
    pub(crate) assert: Expr,
}

/// One value, or the ones of successive periods and the field that says which period applies.
#[derive(Debug)]
pub(crate) enum Periods<T> {
    Always(T),
    ByDate {
        field: Option<String>,
        versions: Vec<Version<T>>,
    },
}

#[derive(Debug)]
pub(crate) struct Version<T> {
    pub(crate) from: Option<i64>,
    pub(crate) to: Option<i64>,
    pub(crate) value: T,
}

#[derive(Debug)]
pub(crate) struct Workflow {
    pub(crate) field: String,
    /// The state a record starts in.
    pub(crate) initial: Option<String>,
    pub(crate) transitions: IndexMap<String, Transition>,
    pub(crate) tasks: Vec<Task>,
}

#[derive(Debug)]
pub(crate) struct Transition {
    pub(crate) label: Option<String>,
    pub(crate) from: Vec<Value>,
    pub(crate) to: Option<String>,
    pub(crate) gate: Gate,
    pub(crate) timer: Option<Timer>,
    pub(crate) statements: Vec<Statement>,
    pub(crate) emits: Vec<Emit>,
}

#[derive(Debug)]
pub(crate) struct Action {
    pub(crate) label: Option<String>,
    pub(crate) gate: Gate,
    pub(crate) input: Fields,
    pub(crate) run: Vec<(String, Cell)>,
    pub(crate) statements: Vec<Statement>,
    pub(crate) emits: Vec<Emit>,
}

/// Who may run an operation, and when.
#[derive(Debug)]
pub(crate) struct Gate {
    /// None where the model names no roles, so everyone may. An empty list lets nobody.
    pub(crate) roles: Option<Vec<String>>,
    pub(crate) when: Option<Guard>,
}

#[derive(Debug)]
pub(crate) enum Guard {
    Compiled(Expr),
    /// Text that no compiler has read. It refuses every call.
    Source,
}

/// When a transition runs by itself: some time after its state is entered, or at the moment a field holds.
#[derive(Debug)]
pub(crate) enum Timer {
    After(Duration),
    At(String),
}

/// Work that waits in a state, and the transition that runs when it is overdue.
#[derive(Debug)]
pub(crate) struct Task {
    pub(crate) state: String,
    pub(crate) due: Duration,
    pub(crate) on_overdue: String,
}

#[derive(Debug)]
pub(crate) struct Emit {
    pub(crate) event: String,
    pub(crate) data: Cell,
}

#[derive(Debug)]
pub(crate) enum Permission {
    Roles(Vec<String>),
    /// What each role is granted.
    ByRole(IndexMap<String, Grant>),
    /// A shape the language does not have. It grants nothing.
    Unknown,
}

#[derive(Debug)]
pub(crate) enum Grant {
    Always,
    Never,
    When(Expr),
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

type Read<T> = Result<T, ModelError>;

/// A part of the document and where it is, for the error that names it.
#[derive(Clone)]
pub(crate) struct Part<'v> {
    at: String,
    pub(crate) value: &'v Value,
}

impl<'v> Part<'v> {
    pub(crate) fn root(value: &'v Value) -> Self {
        Part {
            at: String::new(),
            value,
        }
    }

    pub(crate) fn invalid(&self, problem: impl Into<String>) -> ModelError {
        ModelError::Invalid {
            at: self.at.clone(),
            problem: problem.into(),
        }
    }

    fn inner(&self, name: &str, value: &'v Value) -> Self {
        let at = if self.at.is_empty() {
            name.into()
        } else {
            format!("{}.{name}", self.at)
        };
        Part { at, value }
    }

    /// What is under a key, or `None` for a key that is absent or null.
    pub(crate) fn get(&self, key: &str) -> Option<Self> {
        let value = self.value.get(key);
        (!value.is_null()).then(|| self.inner(key, value))
    }

    fn map(&self) -> Read<&'v Map> {
        self.value
            .as_map()
            .ok_or_else(|| self.invalid("is not an object"))
    }

    pub(crate) fn list(&self) -> Read<Vec<Self>> {
        let items = self
            .value
            .as_list()
            .ok_or_else(|| self.invalid("is not a list"))?;
        Ok(items
            .iter()
            .enumerate()
            .map(|(index, item)| self.inner(&index.to_string(), item))
            .collect())
    }

    /// The entries of an object under `key`, each read by `read`.
    pub(crate) fn each<T>(
        &self,
        key: &str,
        read: impl Fn(Part<'v>) -> Read<T>,
    ) -> Read<IndexMap<String, T>> {
        let Some(part) = self.get(key) else {
            return Ok(IndexMap::new());
        };
        part.map()?
            .iter()
            .map(|(name, value)| Ok((name.clone(), read(part.inner(name, value))?)))
            .collect()
    }

    /// The items of a list under `key`, each read by `read`.
    pub(crate) fn items<T>(&self, key: &str, read: impl Fn(Part<'v>) -> Read<T>) -> Read<Vec<T>> {
        match self.get(key) {
            Some(part) => part.list()?.into_iter().map(read).collect(),
            None => Ok(Vec::new()),
        }
    }

    pub(crate) fn text(&self) -> Read<String> {
        self.value
            .as_str()
            .map(String::from)
            .ok_or_else(|| self.invalid("is not a text"))
    }

    pub(crate) fn text_of(&self, key: &str) -> Read<Option<String>> {
        self.get(key).map(|part| part.text()).transpose()
    }

    fn flag(&self, key: &str) -> bool {
        self.value.get(key).is_truthy()
    }

    pub(crate) fn expr(&self) -> Read<Expr> {
        Expr::from_value(self.value).map_err(|problem| self.invalid(problem))
    }

    fn duration(&self) -> Read<Duration> {
        let duration = self.value.as_str().and_then(Duration::parse);
        duration.ok_or_else(|| self.invalid("is not a duration"))
    }

    pub(crate) fn cell(&self) -> Read<Cell> {
        Cell::compile(self.value).map_err(|problem| self.invalid(problem))
    }

    pub(crate) fn cells(&self) -> Read<Vec<(String, Cell)>> {
        self.map()?
            .iter()
            .map(|(name, value)| Ok((name.clone(), self.inner(name, value).cell()?)))
            .collect()
    }

    /// The value of every period under `versions`, or the one of the part itself.
    pub(crate) fn periods<T>(&self, read: impl Fn(&Self) -> Read<T>) -> Read<Periods<T>> {
        let versions = self.items("versions", |version| {
            let day = |key| match version.get(key) {
                None => Ok(None),
                Some(part) => {
                    let day = part.value.as_str().and_then(crate::temporal::day_of);
                    day.map(Some).ok_or_else(|| part.invalid("is not a date"))
                }
            };
            Ok(Version {
                from: day("validFrom")?,
                to: day("validTo")?,
                value: read(&version)?,
            })
        })?;
        if versions.is_empty() {
            return Ok(Periods::Always(read(self)?));
        }
        Ok(Periods::ByDate {
            field: self.text_of("effectiveDate")?,
            versions,
        })
    }
}

impl Model {
    pub(crate) fn read(document: &Value) -> Read<Self> {
        let root = Part::root(document);
        root.map()?;
        let tenancy = root.get("multitenancy");
        Ok(Model {
            app: root.text_of("app")?.unwrap_or_else(|| "app".into()),
            timezone: match root.get("meta") {
                Some(meta) => meta.text_of("timezone")?,
                None => None,
            }
            .unwrap_or_else(|| "UTC".into()),
            entities: root.each("entities", Entity::read)?,
            types: root.each("types", Entity::read)?,
            decisions: root.each("decisions", |part| Decision::read(&part))?,
            tenant_field: match tenancy {
                Some(part) => Some(part.text_of("field")?.unwrap_or_else(|| "tenantId".into())),
                None => None,
            },
        })
    }
}

impl Entity {
    fn read(part: Part<'_>) -> Read<Self> {
        part.map()?;
        let fields = part.each("fields", Field::read)?;
        // A model says the order where it matters. A field that it leaves out still comes after.
        let mut computed = part.items("computeOrder", |name| name.text())?;
        for name in fields.keys() {
            if !computed.contains(name) {
                computed.push(name.clone());
            }
        }
        computed.retain(|name| {
            fields
                .get(name)
                .is_some_and(|field| field.compute.is_some())
        });
        Ok(Entity {
            key: part.text_of("key")?.unwrap_or_else(|| "id".into()),
            embedded: part.flag("embedded"),
            fields,
            computed,
            rules: part.items("rules", |rule| {
                Ok(Rule {
                    id: rule.text_of("id")?,
                    field: rule.text_of("field")?,
                    message: rule
                        .text_of("message")?
                        .unwrap_or_else(|| "A rule does not hold".into()),
                    check: rule.periods(|version| {
                        let check = version
                            .get("check")
                            .ok_or_else(|| version.invalid("has no 'check'"))?;
                        Ok(Check {
                            expr: check.expr()?,
                            message: version.text_of("message")?,
                        })
                    })?,
                })
            })?,
            invariants: part.items("invariants", |invariant| {
                let assert = invariant
                    .get("assert")
                    .ok_or_else(|| invariant.invalid("has no 'assert'"))?;
                Ok(Invariant {
                    id: invariant.text_of("id")?,
                    message: invariant
                        .text_of("message")?
                        .unwrap_or_else(|| "An invariant does not hold".into()),
                    assert: assert.expr()?,
                })
            })?,
            workflow: part.get("workflow").map(Workflow::read).transpose()?,
            actions: part.each("actions", Action::read)?,
            permissions: part.each("permissions", Permission::read)?,
            traits: part.items("traits", |name| name.text())?,
            read_filter: match part.get("readFilter") {
                None => None,
                Some(filter) => {
                    super::access::check_filter(filter.value)
                        .map_err(|problem| filter.invalid(problem))?;
                    Some(filter.value.clone())
                }
            },
        })
    }
}

impl Field {
    /// A compiled field, or the shorthand of one (`"decimal(12,2)!"`), of which only the type and the
    /// scale are read: that is how an older compiler wrote the fields of a value type.
    fn read(part: Part<'_>) -> Read<Self> {
        if let Some(text) = part.value.as_str() {
            let text = text.trim_start();
            let name = &text[..text
                .find(|c| !crate::expr::is_name_part(c))
                .unwrap_or(text.len())];
            let scale = text.strip_prefix("decimal(").and_then(|rest| {
                let (precision, rest) = rest.split_once(',')?;
                let scale = &rest[..rest.find(')')?];
                precision.parse::<usize>().ok().and(scale.parse().ok())
            });
            let mut field = Field::of(Kind::named(name, None), scale);
            field.uncompiled = true;
            return Ok(field);
        }
        part.map()?;
        let name = part
            .text_of("type")?
            .ok_or_else(|| part.invalid("has no type"))?;
        let bound = |key| match part.get(key) {
            None => Ok(None),
            Some(bound) => match bound.value {
                Value::Number(number) => Ok(Some(number.clone())),
                Value::String(text) if Numeric::from_wire(text).is_some() => {
                    Ok(Numeric::from_wire(text))
                }
                _ => Err(bound.invalid("is not a number")),
            },
        };
        let scale = part.value.get("scale").as_number().map(Numeric::as_f64);
        Ok(Field {
            required: part.flag("required"),
            system: part.flag("system"),
            min: bound("min")?,
            max: bound("max")?,
            values: part.items("values", |value| Ok(value.value.text()))?,
            default: part
                .get("default")
                .map(|default| match default_expression(default.value) {
                    Some(expr) => Default::Computed(expr, default.value.clone()),
                    None => Default::Literal(default.value.clone()),
                }),
            compute: part
                .get("compute")
                .map(|compute| compute.expr())
                .transpose()?,
            element: part
                .get("element")
                .map(Field::read)
                .transpose()?
                .map(Box::new),
            permissions: part.each("permissions", Permission::read)?,
            ..Field::of(
                Kind::named(&name, part.value.get("target").as_str()),
                scale
                    .filter(|scale| scale.fract() == 0.0 && *scale >= 0.0)
                    .map(|scale| scale as usize),
            )
        })
    }

    fn of(kind: Kind, scale: Option<usize>) -> Self {
        Field {
            kind,
            required: false,
            system: false,
            min: None,
            max: None,
            values: Vec::new(),
            scale,
            default: None,
            compute: None,
            element: None,
            permissions: IndexMap::new(),
            uncompiled: false,
        }
    }
}

impl Workflow {
    fn read(part: Part<'_>) -> Read<Self> {
        let first = part
            .items("states", |state| Ok(state.value.as_str().map(String::from)))?
            .into_iter()
            .next();
        let tasks = part.each("tasks", |task| {
            let (Some(due), Some(on_overdue)) = (task.get("due"), task.text_of("onOverdue")?)
            else {
                return Ok(None);
            };
            let state = task.text_of("state")?.unwrap_or_default();
            Ok(Some(Task {
                state,
                due: due.duration()?,
                on_overdue,
            }))
        })?;
        Ok(Workflow {
            field: part.text_of("field")?.unwrap_or_else(|| "status".into()),
            initial: part.text_of("initial")?.or(first.flatten()),
            transitions: part.each("transitions", Transition::read)?,
            tasks: tasks.into_values().flatten().collect(),
        })
    }
}

impl Timer {
    /// The timer of a transition or a statement: `after`, or `timer` as a duration, as
    /// `{ "after": <duration> }` or as `{ "at": <field> }`.
    pub(crate) fn read(part: &Part<'_>) -> Read<Option<Self>> {
        let timer = part.get("timer");
        let after = part.get("after").or_else(|| match &timer {
            Some(timer) if timer.value.as_str().is_some() => Some(timer.clone()),
            Some(timer) => timer.get("after"),
            None => None,
        });
        if let Some(after) = after {
            return after.duration().map(Timer::After).map(Some);
        }
        let Some(timer) = timer else {
            return Ok(None);
        };
        let field = timer.text_of("at")?;
        let field = field.ok_or_else(|| timer.invalid("has neither 'after' nor 'at'"))?;
        Ok(Some(Timer::At(field)))
    }
}

impl Transition {
    fn read(part: Part<'_>) -> Read<Self> {
        let from = part.get("from").map(|from| match from.value {
            Value::List(states) => states.clone(),
            state => vec![state.clone()],
        });
        Ok(Transition {
            label: part.text_of("label")?,
            from: from.unwrap_or_default(),
            to: part.text_of("to")?,
            gate: Gate::read(&part)?,
            timer: Timer::read(&part)?,
            statements: Statement::read_all(&part, "then")?,
            emits: part.items("emit", Emit::read)?,
        })
    }
}

impl Action {
    fn read(part: Part<'_>) -> Read<Self> {
        let statements = if part.get("do").is_some() {
            "do"
        } else {
            "then"
        };
        Ok(Action {
            label: part.text_of("label")?,
            gate: Gate::read(&part)?,
            input: part.each("input", Field::read)?,
            run: part.get("run").map_or(Ok(Vec::new()), |run| run.cells())?,
            statements: Statement::read_all(&part, statements)?,
            emits: part.items("emit", Emit::read)?,
        })
    }
}

impl Gate {
    fn read(part: &Part<'_>) -> Read<Self> {
        let when = match part.get("when") {
            None => None,
            Some(guard) if guard.value.as_map().is_some() => Some(Guard::Compiled(guard.expr()?)),
            Some(_) => Some(Guard::Source),
        };
        Ok(Gate {
            roles: part
                .get("roles")
                .map(|_| part.items("roles", |role| role.text()))
                .transpose()?,
            when,
        })
    }
}

impl Emit {
    fn read(part: Part<'_>) -> Read<Self> {
        if let Some(event) = part.value.as_str() {
            return Ok(Emit {
                event: event.into(),
                data: Cell::Map(Vec::new()),
            });
        }
        let event = part.text_of("event")?.or(part.text_of("name")?);
        Ok(Emit {
            event: event.ok_or_else(|| part.invalid("names no event"))?,
            data: part
                .get("data")
                .map_or(Ok(Cell::Literal(Value::Null)), |data| data.cell())?,
        })
    }
}

impl Permission {
    fn read(part: Part<'_>) -> Read<Self> {
        Ok(match part.value {
            Value::List(_) => {
                Permission::Roles(part.list()?.iter().map(Part::text).collect::<Read<_>>()?)
            }
            Value::Map(roles) => {
                let grant = |(role, grant): (&String, &Value)| {
                    let grant = match grant {
                        Value::Bool(true) => Grant::Always,
                        // A condition is a predicate, and one that cannot be read grants nothing.
                        Value::String(source) => {
                            crate::parser::parse(source).map_or(Grant::Never, Grant::When)
                        }
                        _ => Grant::Never,
                    };
                    (role.clone(), grant)
                };
                Permission::ByRole(roles.iter().map(grant).collect())
            }
            _ => Permission::Unknown,
        })
    }
}
