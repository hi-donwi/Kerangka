//! The syntax tree of a K1 expression, as the parser builds it and as a compiled model holds it.

use crate::decimal::Numeric;
use crate::value::{Map, Value};

/// How deep a tree may be. The parser allows 64 levels, and a chain of operators nests one per operator.
const MAX_DEPTH: usize = 128;

#[derive(Debug, Clone)]
pub(crate) enum Expr {
    Literal(Value),
    Bind(Path),
    Call {
        op: Op,
        name: String,
        args: Vec<Expr>,
    },
}

/// What a call does. `Host` is a function the engine is handed, such as a decision table.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Op {
    Or,
    And,
    Not,
    If,
    Eq,
    Neq,
    Lt,
    Lte,
    Gt,
    Gte,
    Add,
    Sub,
    Neg,
    Mul,
    Div,
    Mod,
    Abs,
    Round,
    Ceil,
    Floor,
    Min,
    Max,
    Clamp,
    Pow,
    Sqrt,
    Exp,
    Log,
    Log10,
    Lower,
    Upper,
    Trim,
    Len,
    Contains,
    StartsWith,
    In,
    Concat,
    Coalesce,
    Count,
    Sum,
    Avg,
    IsSet,
    IsUnchanged,
    Today,
    Now,
    AddDays,
    DiffDays,
    AddDuration,
    Host,
}

impl Op {
    fn named(name: &str, arguments: usize) -> Self {
        match name {
            "||" | "or" => Op::Or,
            "&&" | "and" => Op::And,
            "!" | "not" => Op::Not,
            "if" => Op::If,
            "==" | "eq" => Op::Eq,
            "!=" | "neq" => Op::Neq,
            "<" | "lt" => Op::Lt,
            "<=" | "lte" => Op::Lte,
            ">" | "gt" => Op::Gt,
            ">=" | "gte" => Op::Gte,
            "+" | "add" => Op::Add,
            "-" if arguments == 1 => Op::Neg,
            "neg" => Op::Neg,
            "-" | "subtract" => Op::Sub,
            "*" | "multiply" => Op::Mul,
            "/" | "divide" => Op::Div,
            "%" | "mod" => Op::Mod,
            "abs" => Op::Abs,
            "round" => Op::Round,
            "ceil" => Op::Ceil,
            "floor" => Op::Floor,
            "min" => Op::Min,
            "max" => Op::Max,
            "clamp" => Op::Clamp,
            "pow" | "power" => Op::Pow,
            "sqrt" => Op::Sqrt,
            "exp" => Op::Exp,
            "log" => Op::Log,
            "log10" => Op::Log10,
            "lower" => Op::Lower,
            "upper" => Op::Upper,
            "trim" => Op::Trim,
            "len" => Op::Len,
            "contains" => Op::Contains,
            "startsWith" => Op::StartsWith,
            "in" => Op::In,
            "concat" => Op::Concat,
            "coalesce" => Op::Coalesce,
            "count" => Op::Count,
            "sum" => Op::Sum,
            "avg" => Op::Avg,
            "isSet" => Op::IsSet,
            "isUnchanged" => Op::IsUnchanged,
            "today" => Op::Today,
            "now" => Op::Now,
            "addDays" => Op::AddDays,
            "diffDays" => Op::DiffDays,
            "addDuration" => Op::AddDuration,
            _ => Op::Host,
        }
    }
}

/// A path such as `customer.address.city`, `lines[0].amount` or `values['net total']`.
#[derive(Debug, Clone)]
pub(crate) struct Path {
    pub(crate) text: String,
    pub(crate) segments: Vec<Segment>,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum Segment {
    Name(String),
    Index(usize),
}

impl Path {
    /// Reads the names, `[digits]` and `['names']` of a path, wherever they stand in it.
    pub(crate) fn new(text: String) -> Self {
        let mut segments = Vec::new();
        let mut rest = text.as_str();
        while let Some(first) = rest.chars().next() {
            let length = if is_name_start(first) {
                let length = rest.find(|c| !is_name_part(c)).unwrap_or(rest.len());
                segments.push(Segment::Name(rest[..length].into()));
                length
            } else if let Some((segment, length)) = bracketed(rest) {
                segments.push(segment);
                length
            } else {
                first.len_utf8()
            };
            rest = &rest[length..];
        }
        Path { text, segments }
    }
}

pub(crate) fn is_name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_'
}

pub(crate) fn is_name_part(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `[0]` or `['a name']` at the start of `text`, and how long it is.
fn bracketed(text: &str) -> Option<(Segment, usize)> {
    let inner = text.strip_prefix('[')?;
    let digits = inner.find(|c: char| !c.is_ascii_digit())?;
    if digits > 0 {
        let index = inner[..digits].parse().ok()?;
        return inner[digits..]
            .starts_with(']')
            .then_some((Segment::Index(index), digits + 2));
    }
    let name = inner.strip_prefix(['\'', '"'])?;
    let end = name.find(['\'', '"']).filter(|end| *end > 0)?;
    name[end + 1..]
        .starts_with(']')
        .then(|| (Segment::Name(name[..end].into()), end + 4))
}

impl Expr {
    pub(crate) fn call(name: impl Into<String>, args: Vec<Expr>) -> Self {
        let name = name.into();
        Expr::Call {
            op: Op::named(&name, args.len()),
            name,
            args,
        }
    }

    pub(crate) fn bind(path: impl Into<String>) -> Self {
        Expr::Bind(Path::new(path.into()))
    }

    /// Whether an object is written as an expression node.
    pub(crate) fn is_node(map: &Map) -> bool {
        ["literal", "$bind", "$expr"]
            .iter()
            .any(|key| map.contains_key(*key))
    }

    /// The tree of a compiled model: `{ "literal" }`, `{ "$bind" }` or `{ "$expr", "args" }`.
    pub(crate) fn from_value(value: &Value) -> Result<Self, String> {
        Self::read(value, 0)
    }

    fn read(value: &Value, depth: usize) -> Result<Self, String> {
        if depth > MAX_DEPTH {
            return Err(format!(
                "an expression is more than {MAX_DEPTH} levels deep"
            ));
        }
        let map = value.as_map().ok_or("an expression is not compiled")?;
        if let Some(literal) = map.get("literal") {
            return Ok(Expr::Literal(literal.clone()));
        }
        if let Some(path) = map.get("$bind") {
            let path = path
                .as_str()
                .ok_or("'$bind' of an expression is not a path")?;
            return Ok(Expr::bind(path));
        }
        let name = map.get("$expr").and_then(Value::as_str);
        let name = name.ok_or("an expression has none of 'literal', '$bind' and '$expr'")?;
        let args = match map.get("args") {
            None => &[],
            Some(args) => args
                .as_list()
                .ok_or("'args' of an expression is not a list")?,
        };
        let args = args
            .iter()
            .map(|arg| Self::read(arg, depth + 1))
            .collect::<Result<_, _>>()?;
        Ok(Expr::call(name, args))
    }

    pub(crate) fn to_value(&self) -> Value {
        let entries = match self {
            Expr::Literal(value) => vec![("literal", value.clone())],
            Expr::Bind(path) => vec![("$bind", path.text.as_str().into())],
            Expr::Call { name, args, .. } => {
                let args = args.iter().map(Expr::to_value).collect();
                vec![("$expr", name.as_str().into()), ("args", Value::List(args))]
            }
        };
        Value::Map(
            entries
                .into_iter()
                .map(|(key, value)| (key.to_string(), value))
                .collect(),
        )
    }

    pub(crate) fn number(value: f64) -> Self {
        Expr::Literal(Value::Number(Numeric::Float(value)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_path_is_read_into_its_segments() {
        let name = |text: &str| Segment::Name(text.into());
        let segments = |text: &str| Path::new(text.into()).segments;
        assert_eq!(
            segments("customer.address"),
            [name("customer"), name("address")]
        );
        assert_eq!(
            segments("lines[12].amount"),
            [name("lines"), Segment::Index(12), name("amount")]
        );
        assert_eq!(
            segments("values['net total']"),
            [name("values"), name("net total")]
        );
        assert_eq!(segments("values['']"), [name("values")]);
        assert_eq!(segments("a[99999999999999999999999]"), [name("a")]);
    }

    #[test]
    fn a_tree_that_is_none_is_refused() {
        let read = |json: &str| Expr::from_value(&serde_json::from_str(json).unwrap());
        assert!(read(r#""qty > 0""#).is_err());
        assert!(read(r#"{"args":[]}"#).is_err());
        assert!(read(r#"{"$expr":"+","args":{"a":1}}"#).is_err());
        assert!(read(r#"{"$expr":"now"}"#).is_ok());
    }
}
