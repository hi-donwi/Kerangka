//! Decision tables (`spec/semantics/decisions.md`).

use super::cell::Cell;
use super::model::{Part, Periods, Version};
use super::{Engine, Refusal, Tables};
use crate::decimal::Numeric;
use crate::error::ModelError;
use crate::eval::{holds, Scope};
use crate::expr::Expr;
use crate::value::{Map, Value};
use std::cmp::Ordering;

#[derive(Debug)]
pub(crate) struct Decision {
    pub(crate) inputs: Vec<String>,
    pub(crate) outputs: Vec<String>,
    policy: Policy,
    rows: Periods<Vec<Row>>,
}

#[derive(Debug, Clone, Copy, PartialEq)]
enum Policy {
    First,
    Unique,
    Collect,
}

#[derive(Debug)]
struct Row {
    tests: Vec<Test>,
    outputs: Vec<(String, Cell)>,
}

/// What an input has to be for its row to match.
#[derive(Debug)]
enum Test {
    Any,
    Same(Value),
    Holds(Expr),
    /// A text: a range for a number, if it reads as one, and one of the texts listed for anything else.
    Written {
        range: Option<Range>,
        texts: Vec<String>,
    },
}

/// Bounds and whether each is inside. One that is no number holds nothing.
#[derive(Debug, PartialEq)]
struct Range {
    low: Option<Bound>,
    high: Option<Bound>,
}

#[derive(Debug, PartialEq)]
struct Bound {
    at: Option<Numeric>,
    inside: bool,
}

impl Bound {
    fn new(text: &str, inside: bool) -> Option<Self> {
        let text = text.trim();
        let written = || {
            text.parse()
                .ok()
                .filter(|value: &f64| value.is_finite())
                .map(Numeric::Float)
        };
        Some(Bound {
            at: Numeric::from_wire(text).or_else(written),
            inside,
        })
    }

    fn holds(&self, value: &Numeric, beyond: Ordering) -> bool {
        match self.at.as_ref().and_then(|at| value.compare(at)) {
            Some(Ordering::Equal) => self.inside,
            Some(order) => order == beyond,
            None => false,
        }
    }
}

impl Range {
    /// `>= 5`, `< 100`, `[0..100)`.
    fn read(text: &str) -> Option<Self> {
        for (sign, above, inside) in [
            (">=", true, true),
            (">", true, false),
            ("<=", false, true),
            ("<", false, false),
        ] {
            if let Some(bound) = text.strip_prefix(sign) {
                let bound = Bound::new(bound, inside);
                return Some(if above {
                    Range {
                        low: bound,
                        high: None,
                    }
                } else {
                    Range {
                        low: None,
                        high: bound,
                    }
                });
            }
        }
        let body = text.strip_prefix(['[', '('])?.strip_suffix([']', ')'])?;
        let (low, high) = body.rsplit_once("..")?;
        let is_bound = |text: &str| {
            let digits = text.trim().trim_start_matches('-');
            !digits.is_empty()
                && digits
                    .bytes()
                    .all(|byte| byte.is_ascii_digit() || byte == b'.')
        };
        (is_bound(low) && is_bound(high)).then(|| Range {
            low: Bound::new(low, text.starts_with('[')),
            high: Bound::new(high, text.ends_with(']')),
        })
    }

    fn holds(&self, value: &Numeric) -> bool {
        let above = self
            .low
            .as_ref()
            .is_none_or(|low| low.holds(value, Ordering::Greater));
        above
            && self
                .high
                .as_ref()
                .is_none_or(|high| high.holds(value, Ordering::Less))
    }
}

impl Test {
    fn read(part: &Part<'_>) -> Result<Self, ModelError> {
        Ok(match part.value {
            Value::Null => Test::Any,
            Value::String(text) => {
                let text = text.trim();
                if text.is_empty() || text == "-" {
                    return Ok(Test::Any);
                }
                let unquoted = |text: &str| {
                    let text = text.strip_prefix(['\'', '"']).unwrap_or(text);
                    text.strip_suffix(['\'', '"']).unwrap_or(text).to_string()
                };
                let texts = match text.contains(',') {
                    true => text.split(',').map(|text| unquoted(text.trim())).collect(),
                    false => vec![unquoted(text)],
                };
                Test::Written {
                    range: Range::read(text),
                    texts,
                }
            }
            Value::Map(_) => Test::Holds(part.expr()?),
            Value::List(_) => return Err(part.invalid("is no cell of a decision table")),
            value => Test::Same(value.clone()),
        })
    }

    fn passes(&self, value: &Value, input: &Value) -> bool {
        match self {
            Test::Any => true,
            Test::Same(cell) => value == cell,
            Test::Written {
                range: Some(range), ..
            } if value.as_number().is_some() => {
                value.as_number().is_some_and(|number| range.holds(number))
            }
            Test::Written { texts, .. } => texts.contains(&value.text()),
            Test::Holds(expr) => {
                let names = [("cell", value), ("input", input), ("value", value)];
                holds(
                    expr,
                    &Scope {
                        names: &names,
                        ..Scope::default()
                    },
                )
                .unwrap_or(false)
            }
        }
    }
}

/// An output is written as its value, and a table imported from a sheet may hold a text for a number.
fn typed(value: &Value, declared: Option<&str>) -> Value {
    let Some(text) = value.as_str().map(str::trim) else {
        return value.clone();
    };
    let declared = declared.unwrap_or_default().to_ascii_lowercase();
    let is_one_of = |names: &[&str]| names.iter().any(|name| declared.starts_with(name));
    if is_one_of(&[
        "int", "number", "decimal", "numeric", "float", "double", "money",
    ]) {
        if let Some(number) = Numeric::from_wire(text) {
            return Value::Number(number);
        }
    }
    if is_one_of(&["bool"])
        && (text.eq_ignore_ascii_case("true") || text.eq_ignore_ascii_case("false"))
    {
        return Value::Bool(text.eq_ignore_ascii_case("true"));
    }
    value.clone()
}

impl Decision {
    pub(crate) fn read(part: &Part<'_>) -> Result<Self, ModelError> {
        let column = |column: Part<'_>| {
            let name = column
                .text_of("name")?
                .ok_or_else(|| column.invalid("has no name"))?;
            Ok((name, column.text_of("type")?))
        };
        let inputs = part.items("inputs", |input| Ok(column(input)?.0))?;
        let outputs = part.items("outputs", column)?;
        let policy = match part.text_of("hitPolicy")?.as_deref() {
            None | Some("first") => Policy::First,
            Some("unique") => Policy::Unique,
            Some("collect") => Policy::Collect,
            Some(other) => {
                return Err(part.invalid(format!(
                    "has the hit policy '{other}', which is not supported"
                )))
            }
        };
        let row = |row: Part<'_>, rule: bool| -> Result<Row, ModelError> {
            let cells = if rule {
                row.get("outputs")
            } else {
                Some(row.clone())
            };
            let mut read = Vec::new();
            for (name, declared) in &outputs {
                let written = cells
                    .as_ref()
                    .map_or(&Value::Null, |cells| cells.value.get(name));
                let cell = Cell::compile(&typed(written, declared.as_deref()));
                read.push((name.clone(), cell.map_err(|problem| row.invalid(problem))?));
            }
            let tests = if rule {
                row.items("inputs", |cell| Test::read(&cell))?
            } else {
                let test = |name: &String| {
                    row.get(name)
                        .map_or(Ok(Test::Any), |cell| Test::read(&cell))
                };
                inputs.iter().map(test).collect::<Result<_, _>>()?
            };
            Ok(Row {
                tests,
                outputs: read,
            })
        };
        let rows = part.periods(|version| match version.get("rules") {
            Some(_) => version.items("rules", |rule| row(rule, true)),
            None => version.items("rows", |cells| row(cells, false)),
        })?;
        Ok(Decision {
            inputs,
            outputs: outputs.iter().map(|(name, _)| name.clone()).collect(),
            policy,
            rows,
        })
    }

    /// What the table answers: an object of its outputs, or a list of them for `collect`.
    ///
    /// `now` chooses between the periods of a table that names no field for its effective date.
    pub(crate) fn decide(
        &self,
        name: &str,
        input: &Value,
        now: Option<&str>,
        tables: &Tables<'_>,
    ) -> Result<Value, Refusal> {
        let mut answers = Vec::new();
        for row in self.rows.applicable(input, now)? {
            let passes = |(test, name): (&Test, &String)| test.passes(input.get(name), input);
            if row.tests.iter().zip(&self.inputs).all(passes) {
                answers.push(row.answer(input, tables));
                if self.policy == Policy::First {
                    break;
                }
            }
        }
        match (answers.len(), self.policy) {
            (0, _) => Err(Refusal::new(
                "DECISION_NO_MATCH",
                format!("Decision table '{name}' matched no row"),
            )),
            (_, Policy::Collect) => Ok(Value::List(answers)),
            (2.., Policy::Unique) => {
                let count = answers.len();
                Err(Refusal::new(
                    "UNIQUE_VIOLATION",
                    format!("{count} rows matched in '{name}', which allows one"),
                ))
            }
            _ => Ok(answers.swap_remove(0)),
        }
    }

    /// What a call of the table in an expression is worth: its one output, or an object of several.
    pub(crate) fn call(
        &self,
        name: &str,
        args: Vec<Value>,
        tables: &Tables<'_>,
    ) -> Result<Value, Refusal> {
        let mut args = args.into_iter();
        let input: Map = self
            .inputs
            .iter()
            .map(|name| (name.clone(), args.next().unwrap_or_default()))
            .collect();
        let answer = self.decide(name, &Value::Map(input), None, tables)?;
        let [output] = self.outputs.as_slice() else {
            return Ok(answer);
        };
        Ok(match &answer {
            Value::List(answers) => Value::List(
                answers
                    .iter()
                    .map(|answer| answer.get(output).clone())
                    .collect(),
            ),
            answer => answer.get(output).clone(),
        })
    }
}

impl Row {
    fn answer(&self, input: &Value, tables: &Tables<'_>) -> Value {
        let output = |(name, cell): &(String, Cell)| {
            let given = input.get(name);
            let names = [("cell", given), ("value", given)];
            let scope = Scope {
                names: &names,
                fields: input.as_map(),
                record: Some(input),
                functions: Some(tables),
                ..Scope::default()
            };
            (name.clone(), cell.resolve(&scope))
        };
        Value::Map(self.outputs.iter().map(output).collect())
    }
}

impl<T> Periods<T> {
    /// The value of the period that a record falls in. Outside every period there is none, which is an
    /// error: a date the model says nothing about is not decided by the nearest rule.
    pub(crate) fn applicable(&self, record: &Value, now: Option<&str>) -> Result<&T, Refusal> {
        let (field, versions) = match self {
            Periods::Always(value) => return Ok(value),
            Periods::ByDate { field, versions } => (field, versions),
        };
        let written = match field {
            None => now.map_or_else(crate::temporal::clock, String::from),
            Some(field) if record.get(field).is_blank() => {
                let message = format!("Field '{field}' selects the effective date but the record has no value for it.");
                return Err(Refusal::new("EFFECTIVE_DATE_MISSING", message));
            }
            Some(field) => record.get(field).text(),
        };
        let day = crate::temporal::day_of(&written).ok_or_else(|| {
            let message = format!("'{written}' is not a date, so no period can be selected.");
            Refusal::new("EFFECTIVE_DATE_INVALID", message)
        })?;
        let name = crate::temporal::day_name;
        match versions
            .iter()
            .rfind(|version| version.from.is_some_and(|from| from <= day))
        {
            None => {
                let first = versions
                    .first()
                    .and_then(|version| version.from)
                    .unwrap_or(day);
                let message = format!(
                    "No version covers {}; the first one starts on {}.",
                    name(day),
                    name(first)
                );
                Err(Refusal::new("EFFECTIVE_VERSION_BEFORE_ORIGIN", message))
            }
            Some(Version { to: Some(to), .. }) if day > *to => {
                let message = format!(
                    "No version covers {}; the closest one ended on {}.",
                    name(day),
                    name(*to)
                );
                Err(Refusal::new("EFFECTIVE_VERSION_GAP", message))
            }
            Some(version) => Ok(&version.value),
        }
    }
}

impl Engine {
    pub(crate) fn decision(&self, name: &str) -> Result<&Decision, Refusal> {
        let missing = || {
            Refusal::new(
                "TABLE_NOT_FOUND",
                format!("Decision table '{name}' not found"),
            )
        };
        self.model.decisions.get(name).ok_or_else(missing)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_range_holds_what_is_between_its_bounds() {
        let holds =
            |text: &str, value: f64| Range::read(text).expect(text).holds(&Numeric::Float(value));
        assert!(holds("[0..100)", 0.0) && !holds("[0..100)", 100.0));
        assert!(holds("( -5 .. 5 ]", 5.0) && !holds("( -5 .. 5 ]", -5.0));
        assert!(holds(">= 1e3", 1000.0) && !holds("> 1000", 1000.0));
        assert!(!holds("< soon", 1.0) && !holds(">", 1.0));
        for text in ["5", "[1,2]", "[a..b]", "0..100", "[1..]"] {
            assert_eq!(Range::read(text), None, "{text}");
        }
    }
}
