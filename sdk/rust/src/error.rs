//! What can go wrong, by who has to act on it.

use std::borrow::Cow;
use thiserror::Error;

/// A text that is no K1 expression.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{message} at line {line}, column {column}")]
#[non_exhaustive]
pub struct ParseError {
    /// The code of the specification, such as `UNEXPECTED_TOKEN`.
    pub code: &'static str,
    /// What was found and what was expected.
    pub message: String,
    /// The line the error is on, counted from 1.
    pub line: usize,
    /// The character of that line, counted from 1.
    pub column: usize,
}

impl ParseError {
    pub(crate) fn at(source: &str, offset: usize, code: &'static str, message: String) -> Self {
        let before = &source[..offset];
        let line_start = before.rfind('\n').map_or(0, |at| at + 1);
        ParseError {
            code,
            message,
            line: before.matches('\n').count() + 1,
            column: before[line_start..].chars().count() + 1,
        }
    }
}

/// An expression that has no value, such as a division by zero.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
#[error("{message}")]
#[non_exhaustive]
pub struct EvalError {
    /// The code of the specification, such as `DIVISION_BY_ZERO`.
    pub code: Cow<'static, str>,
    /// What could not be evaluated, and why.
    pub message: String,
    /// Whether a decision table did not decide. No operation goes on without its answer.
    pub(crate) undecided: bool,
}

impl EvalError {
    pub(crate) fn new(code: &'static str, message: impl Into<String>) -> Self {
        EvalError {
            code: code.into(),
            message: message.into(),
            undecided: false,
        }
    }
}

/// A model the engine does not run. It says so when it loads, not when an operation comes.
#[derive(Debug, Error)]
#[non_exhaustive]
pub enum ModelError {
    /// The document is not JSON.
    #[error("the model is not JSON: {0}")]
    Json(#[from] serde_json::Error),
    /// A part of the model is not what a compiled model has there.
    #[error("{at}: {problem}")]
    Invalid {
        /// The part, such as `entities.Invoice.fields.total`.
        at: String,
        /// What is wrong with it.
        problem: String,
    },
}
