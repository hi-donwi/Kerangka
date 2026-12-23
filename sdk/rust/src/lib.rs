//! Run Kerangka models in Rust.
//!
//! [`Engine`] runs a compiled model in this process: it validates records, computes their fields,
//! decides who may do what, and says what a transition or an action changes. It needs no Kerangka
//! server and no JavaScript.
//!
//! ```bash
//! kerangka build invoicing.kerangka.json -o invoicing.kir.json
//! ```
//!
//! ```no_run
//! # fn main() -> Result<(), Box<dyn std::error::Error>> {
//! use kerangka::{Actor, Engine, Operation};
//!
//! let engine = Engine::load(&std::fs::read_to_string("invoicing.kir.json")?)?;
//! let invoice = kerangka::record(&serde_json::json!({ "id": "INV-1", "status": "draft" }))?;
//! let clerk = Actor::new("u-1").role("billing");
//!
//! let done = engine.run(Operation::new("Invoice", "send", &invoice).actor(&clerk))?;
//! println!("store {:?} and act on {:?}", done.record, done.effects);
//! # Ok(()) }
//! ```

mod decimal;
mod engine;
mod error;
mod eval;
mod expr;
mod expression;
mod parser;
mod sidecar;
mod temporal;
mod value;

pub use engine::{
    record, Actor, Available, CloudEvent, Effect, Engine, Execution, Operation, OperationKind,
    ReadScope, Record, Refusal, Violation,
};
pub use error::{EvalError, ModelError, ParseError};
pub use expression::Expression;
pub use sidecar::{Sidecar, SidecarError};
