/**
 * The page `kerangka dev` serves at `/app`: the model's screens, rendered and working.
 *
 * The server compiles each screen for the caller (`GET /screens/...`), `uidl-runtime` renders
 * it, and `@kerangka/uidl` sends what it reads and writes to the same server, which applies the
 * model's permissions and rules. The page adds only what a host has to: the location, the route
 * each list row opens, and a reload after an action so the screen shows the new state.
 */

import { useEffect, useState, useSyncExternalStore } from "react";
import { UIDocumentRenderer, createDocumentState, type DocumentStateStore, type UIDLDocument } from "uidl-runtime";
import {
  createKerangkaDataAdapter,
  createKerangkaMutationHandler,
  createScreensClient,
  withReferenceLabels,
  withRowRoutes,
  type DataAdapter,
  type MutationHandler,
  type ScreenLanding,
  type ScreenView,
} from "@kerangka/uidl";
import mark from "../../studio/src/mark.svg";
import { listedScreens, pathFromHash, resolveRoute, rootOf, routeOf, rowFormId, screenLabel, showsWelcome, type ScreenTarget } from "./routes";
import { DateTimeInput } from "./DateTimeInput";
import { EmbeddedRows } from "./EmbeddedRows";
import { kerangkaTheme } from "./theme";
import { Welcome } from "./Welcome";

/** The server's path prefix, which the page was served under (`/v1/app` gives `/v1`). */
const root = rootOf(window.location.pathname);
const baseUrl = `${window.location.origin}${root}`;
const screensClient = createScreensClient({ baseUrl });
const records = createKerangkaDataAdapter({ baseUrl });
/** The components the screens ask the host for by name. */
const customComponents = { EmbeddedRows, DateTimeInput } as unknown as NonNullable<React.ComponentProps<typeof UIDocumentRenderer>["customComponents"]>;

interface Catalog {
  screens: ScreenView[];
  landing: ScreenLanding | null;
}

export function App() {
  const path = useSyncExternalStore(subscribeToHash, () => pathFromHash(window.location.hash));
  const [catalog, setCatalog] = useState<Catalog>();
  const [failure, setFailure] = useState<string>();

  useEffect(() => {
    Promise.all([screensClient.list(), screensClient.landing()]).then(
      ([screens, landing]) => setCatalog({ screens, landing }),
      (error: unknown) => setFailure(describe(error)),
    );
  }, []);

  const welcome = catalog ? showsWelcome(path, catalog.screens, catalog.landing) : false;
  const target = catalog && !welcome ? resolveRoute(path, catalog.screens, catalog.landing) : undefined;
  return (
    <>
      <header className="bar">
        <a className="brand" href="#/">
          <img src={mark} alt="" width="26" height="26" />
          <span>{document.title}</span>
        </a>
        {/* A model that declares navigation gets it from the screen documents themselves. */}
        {catalog && !catalog.landing ? <Nav screens={catalog.screens} current={target?.viewId} /> : null}
        <a className="index" href={`${root}/`}>
          Developer index
        </a>
      </header>
      <main>
        {failure ? <Notice tone="error">{failure}</Notice> : null}
        {!catalog && !failure ? <Notice>Loading</Notice> : null}
        {catalog && welcome ? <Welcome screens={catalog.screens} root={root} /> : null}
        {catalog && !target && !welcome ? (
          <Notice tone="error">
            {catalog.screens.length === 0 ? "This model has no screens." : `No screen answers to ${path}.`}
          </Notice>
        ) : null}
        {catalog && target ? (
          <Screen key={`${target.viewId}/${target.recordId ?? ""}`} target={target} screens={catalog.screens} />
        ) : null}
      </main>
    </>
  );
}

interface Rendered {
  generation: number;
  document: UIDLDocument;
  store: DocumentStateStore;
  adapter: DataAdapter;
  mutate: MutationHandler;
}

/** One screen. `generation` recompiles it in place after an action changed its record. */
function Screen({ target, screens }: { target: ScreenTarget; screens: ScreenView[] }) {
  const [generation, setGeneration] = useState(0);
  const [rendered, setRendered] = useState<Rendered>();
  const [failure, setFailure] = useState<string>();
  const [done, setDone] = useState<string>();

  useEffect(() => {
    let current = true;
    screensClient.get(target.viewId, target.recordId).then(
      (compiled) => {
        if (!current) return;
        const document = compiled as unknown as UIDLDocument;
        const adapter = adapterFor(document, target.viewId, screens);
        const handle = createKerangkaMutationHandler({ adapter });
        const mutate: MutationHandler = async (request) => {
          setDone(undefined);
          const result = await handle(request);
          if (request.operation === "transition" || request.operation === "delete") {
            // After the runtime has run what follows the action, so a navigation is not lost.
            window.setTimeout(() => {
              setDone(request.transition ? `Action "${request.transition}" applied.` : "Record deleted.");
              setGeneration((value) => value + 1);
            }, 0);
          }
          return result;
        };
        setFailure(undefined);
        setRendered({ generation, document, store: hostStore(document), adapter, mutate });
      },
      (error: unknown) => {
        if (current) setFailure(describe(error));
      },
    );
    return () => {
      current = false;
    };
  }, [target.viewId, target.recordId, screens, generation]);

  if (failure) {
    return (
      <Notice tone="error">
        {failure} <a href="#/">Back to the start</a>
      </Notice>
    );
  }
  if (!rendered) return <Notice>Loading</Notice>;
  return (
    <>
      {done ? <Notice tone="done">{done}</Notice> : null}
      <UIDocumentRenderer
        key={rendered.generation}
        document={rendered.document}
        theme={kerangkaTheme}
        customComponents={customComponents}
        stateStore={rendered.store}
        dataAdapter={rendered.adapter}
        mutationHandler={rendered.mutate}
        onRouteChange={(route) => {
          const next = routeOf(route);
          if (next === undefined) return;
          if (pathFromHash(window.location.hash) === next) setGeneration((value) => value + 1);
          else window.location.hash = next;
        }}
      />
    </>
  );
}

/**
 * A list's rows need the route each one opens and the names of the records they point to; the
 * model's records have neither.
 */
function adapterFor(document: UIDLDocument, viewId: string, screens: ScreenView[]): DataAdapter {
  const view = screens.find((screen) => screen.id === viewId);
  if (view?.kind !== "list" || !view.entity) return records;
  const entity = view.entity;
  const references = view.references ?? [];
  const named =
    references.length > 0
      ? withReferenceLabels(records, (query) => (query.collection === entity ? references : undefined))
      : records;
  const form = rowFormId(document, screens, entity);
  if (!form) return named;
  return withRowRoutes(named, (query) =>
    query.collection === entity ? `/${encodeURIComponent(form)}/:id` : undefined,
  );
}

/** The runtime writes query results into the store and reads the latest snapshot back. */
function hostStore(document: UIDLDocument): DocumentStateStore {
  const store = createDocumentState(document.state);
  return {
    get state() {
      return store.getState().state;
    },
    setState: (path, value) => store.getState().setState(path, value),
    getValue: (path) => store.getState().getValue(path),
    resetState: () => store.getState().resetState(),
    subscribe: (listener) => store.getState().subscribe(listener),
  };
}

function Nav({ screens, current }: { screens: ScreenView[]; current?: string }) {
  const entity = screens.find((screen) => screen.id === current)?.entity;
  return (
    <nav aria-label="Screens">
      {listedScreens(screens).map((screen) => (
        <a
          key={screen.id}
          href={`#/${encodeURIComponent(screen.id)}`}
          aria-current={screen.id === current || (entity && screen.entity === entity) ? "page" : undefined}
        >
          {screenLabel(screen)}
        </a>
      ))}
    </nav>
  );
}

function Notice({ tone, children }: { tone?: "error" | "done"; children: React.ReactNode }) {
  return (
    <p className={`notice ${tone ?? ""}`} role={tone === "error" ? "alert" : "status"}>
      {children}
    </p>
  );
}

function describe(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "forbidden") return `You may not open this screen. ${message}`;
  if (code === "network" || code === "timeout") return `The server did not answer. ${message}`;
  return message;
}

function subscribeToHash(onChange: () => void): () => void {
  window.addEventListener("hashchange", onChange);
  return () => window.removeEventListener("hashchange", onChange);
}
