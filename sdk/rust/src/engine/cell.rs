//! Cells (`spec/semantics/cells.md`): a value that a model writes down, which is an expression when it
//! reads as one, and what is written when it does not or when it comes to nothing.

use crate::error::EvalError;
use crate::eval::{evaluate, Scope};
use crate::expr::{is_name_start, Expr, Segment};
use crate::parser::parse;
use crate::value::Value;

#[derive(Debug)]
pub(crate) enum Cell {
    Literal(Value),
    Computed { expr: Expr, written: Value },
    List(Vec<Cell>),
    Map(Vec<(String, Cell)>),
}

impl Cell {
    pub(crate) fn compile(written: &Value) -> Result<Self, String> {
        let computed = |expr| Cell::Computed {
            expr,
            written: written.clone(),
        };
        Ok(match written {
            Value::List(items) => {
                Cell::List(items.iter().map(Cell::compile).collect::<Result<_, _>>()?)
            }
            Value::Map(map) => match map.get("literal") {
                _ if map.get("operator").and_then(Value::as_str).is_some() => {
                    computed(operation(written)?)
                }
                Some(literal) => Cell::Literal(literal.clone()),
                None if Expr::is_node(map) => computed(Expr::from_value(written)?),
                None => {
                    let entry =
                        |(name, cell): (&String, &Value)| Ok((name.clone(), Cell::compile(cell)?));
                    Cell::Map(map.iter().map(entry).collect::<Result<_, String>>()?)
                }
            },
            Value::String(text) => match text_expression(text) {
                Some(Expr::Literal(value)) => Cell::Literal(value),
                Some(expr) => computed(expr),
                None => Cell::Literal(written.clone()),
            },
            _ => Cell::Literal(written.clone()),
        })
    }

    /// The value of the cell. The only error is a decision table that does not decide: what is written
    /// stands in for any other expression that comes to nothing, and never for that answer.
    pub(crate) fn resolve(&self, scope: &Scope<'_>) -> Result<Value, EvalError> {
        Ok(match self {
            Cell::Literal(value) => value.clone(),
            Cell::Computed { expr, written } => match evaluate(expr, scope) {
                Ok(value) if !value.is_null() => value.into_owned(),
                Err(error) if error.undecided => return Err(error),
                _ => written.clone(),
            },
            Cell::List(cells) => {
                let items = cells.iter().map(|cell| cell.resolve(scope));
                Value::List(items.collect::<Result<_, _>>()?)
            }
            Cell::Map(cells) => {
                let entry =
                    |(name, cell): &(String, Cell)| Ok((name.clone(), cell.resolve(scope)?));
                Value::Map(cells.iter().map(entry).collect::<Result<_, EvalError>>()?)
            }
        })
    }
}

/// What a text stands for: a quoted text for what is between the quotes, a path or an operation for
/// its value, and `None` for a text that is only itself.
fn text_expression(text: &str) -> Option<Expr> {
    let text = text.trim();
    for quote in ['\'', '"'] {
        if let Some(inner) = text
            .strip_prefix(quote)
            .and_then(|rest| rest.strip_suffix(quote))
        {
            return Some(Expr::Literal(inner.into()));
        }
    }
    parse(text)
        .ok()
        .filter(|expr| !matches!(expr, Expr::Literal(_)))
}

/// `{ "operator": "multiply", "args": [ … ] }`.
fn operation(cell: &Value) -> Result<Expr, String> {
    let declared = ["args", "value", "path"]
        .iter()
        .map(|key| cell.get(key))
        .find(|args| !args.is_null());
    let args = match declared {
        Some(Value::List(args)) => args.iter().map(argument).collect::<Result<_, _>>()?,
        Some(arg) => vec![argument(arg)?],
        None => Vec::new(),
    };
    Ok(Expr::call(cell.get("operator").text(), args))
}

fn argument(written: &Value) -> Result<Expr, String> {
    Ok(match written {
        Value::String(text) => {
            text_expression(text).unwrap_or_else(|| Expr::Literal(written.clone()))
        }
        Value::Map(map) => match (map.get("literal"), written.get("path")) {
            (Some(literal @ (Value::List(_) | Value::Map(_))), _) => {
                Expr::Literal(Value::String(literal.text()))
            }
            _ if Expr::is_node(map) => Expr::from_value(written)?,
            (_, Value::String(path)) if map.len() == 1 => Expr::bind(path.as_str()),
            _ if written.get("operator").as_str().is_some() => operation(written)?,
            _ => Expr::Literal(Value::Null),
        },
        Value::List(_) => Expr::Literal(Value::Null),
        scalar => Expr::Literal(scalar.clone()),
    })
}

/// The expression a default is, if it is one: a named call such as `today()`, or a path from what an
/// expression can see, such as `actor.id`. Any other text, `draft` or `o-7`, is the value itself.
pub(crate) fn default_expression(written: &Value) -> Option<Expr> {
    const ROOTS: [&str; 8] = [
        "event",
        "eventMetadata",
        "record",
        "state",
        "data",
        "user",
        "actor",
        "input",
    ];
    let expr = parse(written.as_str()?).ok()?;
    let is_expression = match &expr {
        Expr::Literal(_) => false,
        Expr::Call { name, .. } => name.starts_with(is_name_start),
        Expr::Bind(path) => match path.segments.first() {
            Some(Segment::Name(root)) => {
                ROOTS.contains(&root.as_str()) && path.text[root.len()..].starts_with('.')
            }
            _ => false,
        },
    };
    is_expression.then_some(expr)
}
