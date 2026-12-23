//! One K1 expression, on its own.

use crate::error::{EvalError, ModelError, ParseError};
use crate::eval::{evaluate, Scope};
use crate::expr::Expr;
use crate::value::{map_from_json, Value};
use crate::Record;

/// A K1 expression, such as `total > 1000 && status == 'draft'`.
///
/// ```
/// # fn main() -> Result<(), Box<dyn std::error::Error>> {
/// let total = kerangka::Expression::parse("sum(lines, qty * price)")?;
/// let order = kerangka::record(&serde_json::json!({
///     "lines": [{ "qty": 3, "price": 0.1 }, { "qty": 1, "price": 2 }]
/// }))?;
/// assert_eq!(total.evaluate(&order)?, 2.3);
/// # Ok(()) }
/// ```
#[derive(Debug, Clone)]
pub struct Expression(Expr);

impl Expression {
    /// Reads the text of an expression.
    ///
    /// # Errors
    ///
    /// [`ParseError`], with the place where the text stops being an expression.
    pub fn parse(source: &str) -> Result<Self, ParseError> {
        crate::parser::parse(source).map(Expression)
    }

    /// Reads an expression in the form a compiled model has it: `{ "$expr": "+", "args": [ … ] }`.
    ///
    /// # Errors
    ///
    /// [`ModelError::Invalid`] for JSON that is no expression.
    pub fn from_json(json: &serde_json::Value) -> Result<Self, ModelError> {
        let invalid = |problem| ModelError::Invalid {
            at: "expression".into(),
            problem,
        };
        Expr::from_value(&Value::from_json(json))
            .map(Expression)
            .map_err(invalid)
    }

    /// The expression in the form a compiled model has it.
    pub fn to_json(&self) -> serde_json::Value {
        self.0.to_value().to_json()
    }

    /// The value of the expression, where the keys of `context` are its names. The fields of a
    /// `record` in it are names too. A decimal that no float holds is a text.
    ///
    /// # Errors
    ///
    /// [`EvalError`] for one that has no value, such as a division by zero.
    pub fn evaluate(&self, context: &Record) -> Result<serde_json::Value, EvalError> {
        let context = map_from_json(context);
        let scope = Scope {
            fields: Some(&context),
            ..Scope::default()
        };
        evaluate(&self.0, &scope).map(|value| value.to_json())
    }
}
