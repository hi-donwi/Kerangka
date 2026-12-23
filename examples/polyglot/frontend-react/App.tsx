import { UIDocumentRenderer, createInMemoryAdapter, type UIDLDocument } from "uidl-runtime";
import screen from "../frontend-screens/task-list.uidl.json";

// No records yet: this adapter keeps them in the page. Pass a `DataAdapter` that calls your
// backend to show its records, such as `createHttpAdapter` of `uidl-runtime`.
const dataAdapter = createInMemoryAdapter();

// One screen. `onRouteChange` is told when a button leads to another, and `commandHandler` when a
// form is saved. Pass both to go further.
export function App() {
  return (
    <>
      <h1>Polyglot Task Hub (React + UIDL-Runtime)</h1>
      <UIDocumentRenderer document={screen as unknown as UIDLDocument} dataAdapter={dataAdapter} />
    </>
  );
}
