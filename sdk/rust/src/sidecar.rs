//! The whole Kerangka runtime as a child process, over JSON-RPC.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::{self, BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

/// A running `kerangka serve --stdio`.
///
/// It has what [`Engine`](crate::Engine) leaves to its host: it stores records, plans queries and runs
/// the policies that answer an event. It needs Node.js and the `kerangka` command. The process ends
/// when this is dropped.
///
/// ```no_run
/// # fn main() -> Result<(), kerangka::SidecarError> {
/// use kerangka::Sidecar;
/// use serde_json::json;
///
/// let mut sidecar = Sidecar::start("invoicing.kerangka.json")?;
/// sidecar.call("put", json!({ "entity": "Invoice", "record": { "id": "INV-1", "status": "draft" } }))?;
/// let sent = sidecar.call("run", json!({
///     "action": "Invoice.send",
///     "record": { "id": "INV-1" },
///     "actor": { "id": "u-1", "roles": ["billing"] },
/// }))?;
/// assert_eq!(sent["ok"], true, "refused: {}", sent["error"]);
/// # Ok(()) }
/// ```
#[derive(Debug)]
pub struct Sidecar {
    process: Child,
    requests: ChildStdin,
    answers: BufReader<ChildStdout>,
    asked: u64,
}

/// Why a sidecar gave no answer.
#[derive(Debug, thiserror::Error)]
#[non_exhaustive]
pub enum SidecarError {
    /// The process could not be started, or is gone.
    #[error("the sidecar cannot be reached: {0}")]
    Io(#[from] io::Error),
    /// It wrote something that is no answer.
    #[error("the sidecar wrote something that is no answer: {0}")]
    Json(#[from] serde_json::Error),
    /// It does not know the method, or cannot read the parameters.
    #[error("{message} ({code})")]
    Refused {
        /// The code of JSON-RPC.
        code: i64,
        /// What is wrong with the request.
        message: String,
    },
}

#[derive(Deserialize)]
struct Answer {
    id: Value,
    #[serde(default)]
    result: Value,
    error: Option<Fault>,
}

#[derive(Deserialize)]
struct Fault {
    code: i64,
    message: String,
}

impl Sidecar {
    /// Starts the `kerangka` command of the `PATH` with a model.
    ///
    /// # Errors
    ///
    /// [`SidecarError::Io`] when there is no such command.
    pub fn start(model: impl AsRef<Path>) -> Result<Self, SidecarError> {
        Self::spawn(
            Command::new("kerangka")
                .arg("serve")
                .arg(model.as_ref())
                .arg("--stdio"),
        )
    }

    /// Starts a command of your own that serves the protocol, such as `npx kerangka serve … --stdio
    /// --session app.db`, which keeps its records.
    ///
    /// # Errors
    ///
    /// [`SidecarError::Io`] when the command cannot be started.
    pub fn spawn(command: &mut Command) -> Result<Self, SidecarError> {
        let mut process = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        let gone = || io::Error::from(io::ErrorKind::BrokenPipe);
        let requests = process.stdin.take().ok_or_else(gone)?;
        let answers = BufReader::new(process.stdout.take().ok_or_else(gone)?);
        Ok(Sidecar {
            process,
            requests,
            answers,
            asked: 0,
        })
    }

    /// Calls a method: `run`, `can`, `validate`, `get`, `list`, `put`, `decide`, `queryPlan`, `handle` …
    ///
    /// An operation that the model refuses is an answer too: look at its `ok`.
    ///
    /// # Errors
    ///
    /// [`SidecarError`] when there is no answer.
    pub fn call(&mut self, method: &str, params: impl Serialize) -> Result<Value, SidecarError> {
        self.asked += 1;
        let request = json!({ "jsonrpc": "2.0", "id": self.asked, "method": method, "params": serde_json::to_value(params)? });
        self.requests.write_all(format!("{request}\n").as_bytes())?;
        self.requests.flush()?;
        loop {
            let mut line = String::new();
            if self.answers.read_line(&mut line)? == 0 {
                return Err(
                    io::Error::new(io::ErrorKind::UnexpectedEof, "the process ended").into(),
                );
            }
            let answer: Answer = serde_json::from_str(&line)?;
            // The answer to a call that failed half way is not the answer to this one.
            if answer.id != self.asked {
                continue;
            }
            return match answer.error {
                Some(Fault { code, message }) => Err(SidecarError::Refused { code, message }),
                None => Ok(answer.result),
            };
        }
    }
}

impl Drop for Sidecar {
    fn drop(&mut self) {
        // Nothing is under way between two calls. Waiting for the process leaves no zombie.
        let _ = self.process.kill();
        let _ = self.process.wait();
    }
}
