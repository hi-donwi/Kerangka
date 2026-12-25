# Hono Adapter

`createKerangkaHonoApp(kir, options)` mounts the model's REST, MCP and UIDL screen routes.
Authorization uses the engine's permissions and read filters; authentication belongs to the host.

## A Path Prefix

Use one of the two, according to who owns the server.

The app is the whole server, and everything is to be under `/v1`:

```ts
const app = createKerangkaHonoApp(kir, { basePath: "/v1" });
// serve(app) or export default app: /v1/api/invoice, /v1/openapi.json
```

It answers only under the prefix, the reference page is at `/v1/docs`, its OpenAPI document says `servers: [{ url: "/v1" }]`, and `/health` and `/livez`
answer at the root too, where probes ask. Give `serverUrl` for a whole address; the prefix is added to it.

The app is a part of yours: mount it with Hono and leave `basePath` out.

```ts
const host = new Hono().route("/v1", createKerangkaHonoApp(kir, { serverUrl: "https://api.example.com/v1" }));
```

The routes, the tenant and actor checks, the redirects and the reference page at `/v1/docs` work under the mount. Hono does not carry the app's own
answer for a path nothing matches into the host, so an unsupported method on an entity path is answered 404 there
instead of 405, and the OpenAPI document names the server only from `serverUrl`. `basePath` given together with the
same mount path does not put the prefix twice; mounted anywhere else, such an app answers 404.

The Go server takes a prefix from `net/http`: `mux.Handle("/v1/", http.StripPrefix("/v1", server.New(doc, store)))`.

## Verified Request Context

Pass a resolver that authenticates the request and verifies the actor's current tenant membership
and roles. It receives a standard Web `Request` and returns the existing `ActorContext` shape:
`{ id, roles, tenantId }`, or `null` when no principal is established.

```ts
import { createKerangkaHonoApp, type KerangkaHonoOptions } from "@kerangka/adapter-hono";
import type { KIRDocument } from "@kerangka/compiler";
import type { StorePort } from "@kerangka/ports";

export function createHostApp(
  kir: KIRDocument,
  store: StorePort,
  authenticate: NonNullable<KerangkaHonoOptions["resolveContext"]>
) {
  return createKerangkaHonoApp(kir, { store, resolveContext: authenticate });
}
```

The host must implement `authenticate`; copying `X-Actor-*`, `X-Tenant-Id` or `?tenantId=` into
its return value is not authentication. Check active membership and role revocation on every
request. The adapter resolves once per data request and uses that snapshot throughout it.

When `resolveContext` is present, context headers and the tenant query parameter cannot supply
or override the principal. A null result never falls back to them. An exception fails closed
with a generic 500 problem; no internal identity-service message is returned.

Models declaring `multitenancy` require a nonempty `tenantId` for every data route, including
CRUD, named queries, MCP calls and `/screens`. Missing scope answers 403 `TENANT_REQUIRED`
before accessing data. Metadata (`/health`, `/livez`, `/openapi.json`, `/schema.graphql`,
`/api/mcp/tools`), static `/uidl` routes and CORS preflight remain public.

## MCP Tools

`GET /api/mcp/tools` lists the tools of the model, and `POST /api/mcp/call` runs one:

```json
{ "name": "action_order_mark_paid", "arguments": { "id": "o-1", "input": { "method": "card" } } }
```

A tool does what the route for the same thing does: it asks for the same permissions, roles,
conditions and tenant, it stores the change, and it sends the events and effects. The answer is
200 with `{ content: [{ type: "text", text }] }`. A call that is refused has `isError: true` as
well, and its text names the code and the reason, because an assistant reads the result and not
the HTTP status. A request without a verified tenant that the model asks for is still a 403.

Who calls is the principal of the request. `roles`, `actorId` and `tenantId` in the arguments
name nobody, here as in a call to `KerangkaServer`.

An assistant that you connect can change and delete records, as far as the model lets the
principal of its requests do so. Give it a principal of its own, with the roles it needs.

A name with a dot, such as `Order.mark_paid`, is no tool that is listed. It runs the action on
the `record` in the arguments, answers what the action would make of it, and stores nothing.

## Header Trust Migration

Context headers are ignored by default. For local Hono development, opt in explicitly:

```ts
const devApp = createKerangkaHonoApp(kir, { trustContextHeaders: true });
```

Only this mode accepts `X-Actor-Id`, comma-separated `X-Actor-Roles`, and `X-Tenant-Id`
(or `?tenantId=` when the tenant header is absent). Do not expose it directly to untrusted
clients. A trusted reverse proxy must strip client-supplied context headers before setting its
own. A supplied resolver always takes precedence over this flag.

The separate Node sidecar behind `kerangka dev` does not use this Hono factory and is not
changed by this slice.

## Tenant And Retry Boundaries

All item lookups pass the verified tenant to the store. A foreign item therefore answers 404,
not the previous 403 obtained by loading the row outside its tenant scope. Read filters still
apply to records returned by the scoped lookup.

Creates inject an omitted tenant discriminator before validation. Client bodies, computed
records, actions and transitions cannot change it to another tenant. The configured
`multitenancy.field` defaults to `tenantId`.

Idempotency entries are namespaced by application and verified context. Identical retries in
one context replay normally; another tenant, actor or changed role cannot reuse that cached
response. Existing raw-key entries are intentionally not replayed. Custom idempotency stores
must treat the adapter's storage key as opaque rather than interpret it as the raw HTTP header.

See [ADR-0047](../../docs/adr/0047-hono-context-is-owned-by-the-host.md) for the security decision.
