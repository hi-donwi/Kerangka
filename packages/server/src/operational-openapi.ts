/**
 * Server-facing exports for the shared operational route and OpenAPI definitions.
 */

import type * as http from "node:http";
import type { OperationalRoute } from "@kerangka/compiler";
import type { SessionStoreLike } from "./session-store.js";

export {
  matchRoute,
  operationalOpenAPI,
  OPERATIONAL_ROUTES,
  servedRoutes,
  unavailableFor,
  type OperationalRoute,
  type SessionNeed,
  withOperationalRoutes
} from "@kerangka/compiler";

export interface OperationalContext {
  route: OperationalRoute;
  /** The path captures, in the order they appear in route.path. */
  params: string[];
  req: http.IncomingMessage;
  res: http.ServerResponse;
  url: URL;
  session: SessionStoreLike | null;
  server: unknown;
}
