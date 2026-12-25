# ADR-0074: A Server Answers Under a Base Path

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

Both TypeScript servers answered at the root of an address only. Behind a gateway that gives a service a path, such as
`/v1` or `/billing`, the pages, the redirect and the OpenAPI document pointed at the root, so a proxy had to cut the
prefix off and a client still was told the wrong addresses.

## Decision

**1. One option, `basePath`,** on `KerangkaServer` and `createKerangkaHonoApp`, `--base-path` on `serve` and `dev`, and
none by default. It is read once by one function: a leading slash, no trailing one, segments of unreserved characters,
no `.`, `..`, empty segment or query. Anything else stops the start, since the value is written into links and headers.

**2. The server itself answers under the prefix.** A request outside of it is 404, and a proxy passes the path on as it
is. Every address the server writes starts with the prefix: links of the playground, the files of the app page, the
redirect from `/uidl` to `/screens`, and `servers` of the served OpenAPI document. The app page reads the prefix off its
own address. So does the reference page at `/docs` (ADR-0071): its link to the document is relative, and the requests
it sends and the curl lines it shows take the prefix from the address of the page, under a mount as well.

**3. Probes stay where they are asked.** The Hono app answers `/health` and `/livez` at the root as well as under the
prefix, because what probes a process usually goes to it directly. The Node server has no probe routes.

**4. Mounting is not the option.** An application that mounts the Hono app with `parent.route("/v1", app)` leaves
`basePath` out. The option takes the prefix off before the routes are matched instead of writing it into them, so giving
both with the same path does not double it.

**5. The model's documents keep their own paths.** An endpoint named inside a UIDL document, and the paths of an OpenAPI
document, are relative to the base URL of the server, which a client is given with the prefix. The reference page lists those
paths as the document writes them.

## Consequences

- Without the option nothing changes.
- The OpenAPI document of a server with a prefix names a relative server, `/v1`, which a reader resolves against the
  address it got the document from. Without a prefix it still names the address the server was started on.
- Neither host sets a cookie, so there is no cookie path to narrow.
- The Go server needs no option: `http.StripPrefix` in front of it serves it under a path.
