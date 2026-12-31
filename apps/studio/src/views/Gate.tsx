import { useState, type FormEvent } from "react";
import markUrl from "../mark.svg";

/** The screens before a project is open: no token yet, opening, or refused. */

export function Opening({ error, onRetry }: { error: string | null; onRetry: () => void }) {
  return (
    <main className="gate">
      <img src={markUrl} alt="" width={40} height={40} />
      {error ? (
        <div role="alert" className="gate-card">
          <h1>Studio could not open this project</h1>
          <p>{error}</p>
          <p className="muted">
            Check that <code>kerangka studio</code> is still running and that this page was opened from the link it printed.
          </p>
          <button type="button" className="button primary" onClick={onRetry}>
            Try again
          </button>
        </div>
      ) : (
        <p className="muted" role="status">
          Opening the project
        </p>
      )}
    </main>
  );
}

export function AccessGate({ onOpen }: { onOpen: (token: string) => void }) {
  const [value, setValue] = useState("");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (value.trim()) onOpen(value.trim());
  };
  return (
    <main className="gate">
      <img src={markUrl} alt="" width={40} height={40} />
      <form className="gate-card" aria-label="Studio access" onSubmit={submit}>
        <h1>Access needed</h1>
        <p>
          Open Studio from the link the <code>kerangka studio</code> command prints. That link carries the access token for
          this session.
        </p>
        <label htmlFor="studio-token">Access token</label>
        <input id="studio-token" type="password" autoComplete="off" value={value} onChange={(event) => setValue(event.target.value)} />
        <button type="submit" className="button primary" disabled={!value.trim()}>
          Open project
        </button>
      </form>
    </main>
  );
}
