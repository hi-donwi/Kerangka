//! The value of an expression in a scope (`spec/semantics/expressions.md`).

use crate::decimal::Numeric;
use crate::error::EvalError;
use crate::expr::{Expr, Op, Path, Segment};
use crate::temporal;
use crate::value::{Map, Value, NULL};
use std::borrow::Cow;
use std::cmp::Ordering;

type Outcome<'v> = Result<Cow<'v, Value>, EvalError>;

/// Functions a model adds to K1. `None` for a name that is none of them.
pub(crate) trait Functions {
    fn call(&self, name: &str, args: Vec<Value>) -> Option<Result<Value, EvalError>>;

    /// The moment the expressions of an operation share. `None` is the time of the clock.
    fn now(&self) -> Option<&str>;

    /// The zone whose day `today()` is.
    fn timezone(&self) -> &str;
}

/// What the names of an expression mean.
#[derive(Clone, Copy, Default)]
pub(crate) struct Scope<'v> {
    /// Names given one by one, such as `input` and `now`. They come first.
    pub(crate) names: &'v [(&'v str, &'v Value)],
    /// An object whose keys are names.
    pub(crate) fields: Option<&'v Map>,
    /// The record the expression is about: `record`, `data`, and its fields by their bare name.
    pub(crate) record: Option<&'v Value>,
    pub(crate) functions: Option<&'v dyn Functions>,
    /// One row of `sum` or `avg`, whose fields are names, and the scope around it.
    pub(crate) row: Option<(&'v Value, &'v Scope<'v>)>,
}

impl<'v> Scope<'v> {
    fn row(item: &'v Value, outer: &'v Scope<'v>) -> Self {
        Scope {
            functions: outer.functions,
            row: Some((item, outer)),
            ..Scope::default()
        }
    }

    /// What the scope itself calls by this name.
    fn name(&self, name: &str) -> Option<&'v Value> {
        if let Some((item, outer)) = self.row {
            let own = match item {
                Value::Map(fields) => fields.get(name),
                _ => (name == "item").then_some(item),
            };
            // `record` is the outer record, whatever the row calls its fields.
            return own
                .filter(|_| name != "record")
                .or_else(|| outer.name(name));
        }
        let given = self
            .names
            .iter()
            .find(|(given, _)| *given == name)
            .map(|(_, value)| *value);
        given
            .or_else(|| self.fields.and_then(|fields| fields.get(name)))
            .or_else(|| self.record.filter(|_| name == "record" || name == "data"))
    }

    /// What a bare name means: a name of the scope, or a field of what it is about. In a row a name
    /// is one of the row, and never the field of that name on the record.
    fn find(&self, name: &str) -> Option<&'v Value> {
        let held = |holder: &str| {
            self.name(holder)
                .and_then(Value::as_map)
                .and_then(|fields| fields.get(name))
        };
        match self.name(name) {
            None if self.row.is_none() => held("record")
                .or_else(|| held("state"))
                .or_else(|| held("data")),
            found => found,
        }
    }

    pub(crate) fn resolve(&self, path: &Path) -> &'v Value {
        if let Some(value) = self.find(&path.text) {
            return value;
        }
        let Some((Segment::Name(first), rest)) = path.segments.split_first() else {
            return &NULL;
        };
        let step = |held: &'v Value, segment: &Segment| match (held, segment) {
            (Value::Map(fields), Segment::Name(name)) => fields.get(name),
            (Value::Map(fields), Segment::Index(index)) => fields.get(&index.to_string()),
            (Value::List(items), Segment::Index(index)) => items.get(*index),
            _ => None,
        };
        let first = self.find(first);
        first
            .and_then(|root| rest.iter().try_fold(root, step))
            .unwrap_or(&NULL)
    }
}

pub(crate) fn evaluate<'v>(expr: &'v Expr, scope: &Scope<'v>) -> Outcome<'v> {
    match expr {
        Expr::Literal(value) => Ok(Cow::Borrowed(value)),
        Expr::Bind(path) => Ok(Cow::Borrowed(scope.resolve(path))),
        Expr::Call { op, name, args } => call(*op, name, args, scope),
    }
}

/// Whether an expression holds in a scope.
pub(crate) fn holds(expr: &Expr, scope: &Scope<'_>) -> Result<bool, EvalError> {
    Ok(evaluate(expr, scope)?.is_truthy())
}

fn call<'v>(op: Op, name: &str, args: &'v [Expr], scope: &Scope<'v>) -> Outcome<'v> {
    let operand = |index: usize| -> Outcome<'v> {
        args.get(index)
            .map_or(Ok(Cow::Borrowed(&NULL)), |arg| evaluate(arg, scope))
    };
    let result = match op {
        Op::Or | Op::And => {
            let left = operand(0)?;
            return if left.is_truthy() == (op == Op::Or) {
                Ok(left)
            } else {
                operand(1)
            };
        }
        Op::If => return operand(if operand(0)?.is_truthy() { 1 } else { 2 }),
        Op::Coalesce => {
            for arg in args {
                let value = evaluate(arg, scope)?;
                if !value.is_null() {
                    return Ok(value);
                }
            }
            Value::Null
        }
        Op::Concat => {
            // An argument that fails is an error even beside one without a value.
            let parts = args
                .iter()
                .map(|arg| evaluate(arg, scope))
                .collect::<Result<Vec<_>, _>>()?;
            match parts.iter().any(|part| part.is_null()) {
                true => Value::Null,
                false => Value::String(parts.iter().map(|part| part.text()).collect()),
            }
        }
        Op::Sum | Op::Avg => {
            let items = operand(0)?;
            let items = items.as_list().unwrap_or_default();
            let total = sum(items, args.get(1), scope)?;
            match op {
                Op::Avg if !items.is_empty() => {
                    let count = Numeric::Float(items.len() as f64);
                    Value::Number(total.div(&count).unwrap_or(count))
                }
                _ => Value::Number(total),
            }
        }
        Op::Host => {
            let args = args
                .iter()
                .map(|arg| Ok(evaluate(arg, scope)?.into_owned()))
                .collect::<Result<_, _>>()?;
            return match scope
                .functions
                .and_then(|functions| functions.call(name, args))
            {
                Some(value) => value.map(Cow::Owned),
                None => Err(EvalError::new(
                    "UNKNOWN_OPERATOR",
                    format!("Unknown function or operator '{name}'"),
                )),
            };
        }
        _ => {
            let (left, right) = (operand(0)?, operand(1)?);
            built_in(op, name, &left, &right, || operand(2), scope)?
        }
    };
    Ok(Cow::Owned(result))
}

/// The sum of a list of numbers, or of what a row expression comes to on each. What is no number
/// adds nothing.
fn sum<'v>(items: &[Value], of: Option<&'v Expr>, scope: &Scope<'v>) -> Result<Numeric, EvalError> {
    let mut total = Numeric::Float(0.0);
    for item in items {
        let value = match (of, item) {
            (None, item) => Cow::Borrowed(item),
            (Some(Expr::Literal(Value::String(field))), Value::Map(fields)) => {
                Cow::Borrowed(fields.get(field).unwrap_or(&NULL))
            }
            (Some(Expr::Literal(Value::String(_))), item) => Cow::Borrowed(item),
            (Some(of), item) => Cow::Owned(evaluate(of, &Scope::row(item, scope))?.into_owned()),
        };
        match value.as_ref() {
            Value::Number(Numeric::Float(value)) if value.is_nan() => {}
            Value::Number(number) => total = total.add(number),
            _ => {}
        }
    }
    Ok(total)
}

/// The operators and functions whose arguments are all evaluated first.
fn built_in<'v>(
    op: Op,
    name: &str,
    left: &Value,
    right: &Value,
    third: impl FnOnce() -> Outcome<'v>,
    scope: &Scope<'v>,
) -> Result<Value, EvalError> {
    let now = || {
        let given = scope.name("now").and_then(Value::as_str);
        given
            .or_else(|| scope.functions?.now())
            .map_or_else(|| Ok(temporal::clock()), temporal::normalize)
    };
    Ok(match op {
        Op::Not => Value::Bool(!left.is_truthy()),
        Op::Eq => Value::Bool(left == right),
        Op::Neq => Value::Bool(left != right),
        Op::Lt => Value::Bool(left.order(right).is_some_and(Ordering::is_lt)),
        Op::Lte => Value::Bool(left.order(right).is_some_and(Ordering::is_le)),
        Op::Gt => Value::Bool(left.order(right).is_some_and(Ordering::is_gt)),
        Op::Gte => Value::Bool(left.order(right).is_some_and(Ordering::is_ge)),
        Op::In => Value::Bool(
            !left.is_null() && right.as_list().is_some_and(|items| items.contains(left)),
        ),
        Op::Contains => Value::Bool(match left {
            _ if right.is_null() => false,
            Value::String(text) => text.contains(&right.text()),
            Value::List(items) => items.contains(right),
            _ => false,
        }),
        Op::StartsWith => Value::Bool(
            !left.is_null() && !right.is_null() && left.text().starts_with(&right.text()),
        ),
        Op::IsSet => Value::Bool(!left.is_null()),
        Op::IsUnchanged => Value::Bool(match scope.name("initial").and_then(Value::as_map) {
            Some(initial) => {
                let field = left.as_str().unwrap_or_default();
                initial.get(field).unwrap_or(&NULL) == scope.find(field).unwrap_or(&NULL)
            }
            None => true,
        }),
        Op::Len => Value::float(match left {
            Value::String(text) => text.chars().count() as f64,
            value => value.as_list().map_or(0, <[Value]>::len) as f64,
        }),
        Op::Count => Value::float(left.as_list().map_or(0, <[Value]>::len) as f64),
        Op::Now => now()?.as_str().into(),
        Op::Today => {
            let zone = left
                .as_str()
                .or_else(|| scope.functions.map(Functions::timezone))
                .or_else(|| scope.name("timezone").and_then(Value::as_str));
            Value::String(temporal::today(zone.unwrap_or("UTC"), &now()?)?)
        }
        _ if left.is_null() => Value::Null,
        Op::Lower => Value::String(left.text().to_lowercase()),
        Op::Upper => Value::String(left.text().to_uppercase()),
        Op::Trim => left.text().trim().into(),
        Op::Clamp => {
            let highest = third()?;
            match (left, right, highest.as_ref()) {
                (Value::Number(value), Value::Number(lowest), Value::Number(highest)) => {
                    Value::Number(value.max(lowest).min(highest))
                }
                _ => return Err(not_numeric(name)),
            }
        }
        Op::Round => {
            let places = match right {
                Value::Number(Numeric::Float(places)) => *places,
                _ => 0.0,
            };
            Value::Number(number(name, left)?.round(places))
        }
        Op::Neg | Op::Abs | Op::Ceil | Op::Floor | Op::Sqrt | Op::Exp | Op::Log | Op::Log10 => {
            Value::Number(of_one(op, name, number(name, left)?)?)
        }
        _ if right.is_null() => Value::Null,
        Op::AddDays => match right {
            Value::Number(Numeric::Float(days)) => {
                Value::String(temporal::add_days(&left.text(), *days)?)
            }
            _ => {
                return Err(EvalError::new(
                    "TYPE_ERROR",
                    "addDays() requires a number of days as second argument",
                ))
            }
        },
        Op::DiffDays => Value::float(temporal::diff_days(&left.text(), &right.text())?),
        Op::AddDuration => Value::String(temporal::add_duration(&left.text(), &right.text())?),
        Op::Add | Op::Sub if left.as_str().is_some() && right.as_str().is_some() => {
            return of_texts(op, name, &left.text(), &right.text());
        }
        _ => Value::Number(of_two(op, name, number(name, left)?, number(name, right)?)?),
    })
}

fn not_numeric(name: &str) -> EvalError {
    EvalError::new("TYPE_ERROR", format!("'{name}' expects numbers"))
}

fn number<'a>(name: &str, value: &'a Value) -> Result<&'a Numeric, EvalError> {
    value.as_number().ok_or_else(|| not_numeric(name))
}

/// `+` joins two texts, and moves a date by a duration as `-` does.
fn of_texts(op: Op, name: &str, left: &str, right: &str) -> Result<Value, EvalError> {
    let is_duration = right.trim_start_matches(['+', '-']).starts_with(['P', 'p']);
    if temporal::starts_as_date(left) && is_duration {
        let duration = temporal::duration_of(right)?;
        let duration = if op == Op::Sub {
            duration.negated()
        } else {
            duration
        };
        return duration.after(left).map(Value::String);
    }
    if op == Op::Sub {
        return Err(not_numeric(name));
    }
    Ok(Value::String(format!("{left}{right}")))
}

fn of_one(op: Op, name: &str, value: &Numeric) -> Result<Numeric, EvalError> {
    let zero = Numeric::Float(0.0);
    let order = value.compare(&zero);
    let outside = match op {
        Op::Sqrt => order == Some(Ordering::Less),
        Op::Log | Op::Log10 => order != Some(Ordering::Greater),
        _ => false,
    };
    if outside {
        return Err(EvalError::new(
            "DOMAIN_ERROR",
            format!("{name}() has no value for {value}"),
        ));
    }
    let float = value.as_f64();
    Ok(match op {
        Op::Neg => value.negate(),
        Op::Abs => value.abs(),
        Op::Ceil => value.ceil(),
        Op::Floor => value.floor(),
        Op::Sqrt => Numeric::approximate(float.sqrt()),
        Op::Exp => Numeric::approximate(float.exp()),
        Op::Log => Numeric::approximate(float.ln()),
        _ => Numeric::approximate(float.log10()),
    })
}

fn of_two(op: Op, name: &str, left: &Numeric, right: &Numeric) -> Result<Numeric, EvalError> {
    Ok(match op {
        Op::Add => left.add(right),
        Op::Sub => left.sub(right),
        Op::Mul => left.mul(right),
        Op::Div => left
            .div(right)
            .ok_or_else(|| EvalError::new("DIVISION_BY_ZERO", "Division by zero"))?,
        Op::Mod => left
            .rem(right)
            .ok_or_else(|| EvalError::new("MODULO_BY_ZERO", "Modulo by zero"))?,
        Op::Min => left.min(right),
        Op::Max => left.max(right),
        Op::Pow => left.pow(right),
        _ => {
            return Err(EvalError::new(
                "UNKNOWN_OPERATOR",
                format!("Unknown function or operator '{name}'"),
            ))
        }
    })
}
