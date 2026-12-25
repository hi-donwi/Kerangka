# ADR-0071: Both Hosts Serve an API Reference Page

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

`/openapi.json` says the whole contract: fields, who may call, headers, problem codes and examples. A person reading
it needs a viewer, and the common ones are large programs that are downloaded or loaded from a CDN. A server that
runs offline, or an operator who allows no outside script, has no way to read its own API or to try it.

## Decision

**1. `GET /docs` serves one HTML page on both hosts,** made from the document that host serves at `/openapi.json`. It
has no file of its own to fetch: the style and the script are in the page. The module is `api-page.ts` in
`@kerangka/adapter-hono`, which the server package already depends on. It adds no dependency and no build step.

**2. The server writes the page; the script only reads it.** Text of the model is the user's input, so it is escaped
once, where the HTML is written, and the script never writes HTML. The policy allows the page's own style and script
by a nonce, new for each answer, and requests to the same origin only.

**3. The form sends a real request,** from the browser to the origin and base path of the page, so a Hono app mounted
under a path keeps working. The headers that say who the caller is are filled in once at the top, and the page says
that in production a trusted proxy or host sets them. `DELETE` is confirmed first. A stream is not sent from the page;
its `curl` command is shown.

**4. It is on by default and `apiPage: false` turns it off,** as an option of `KerangkaServer` and of
`createKerangkaHonoApp`. `/openapi.json` is served either way. The document leaves `/docs` out, as it does the other
pages.

## Consequences

- The page shows what the document says and nothing else. What is wrong or missing there is fixed in the generator.
- It is not a general OpenAPI viewer: it reads the shapes this generator writes.
- It tells a visitor nothing that `/openapi.json` does not. An application that does not publish the document should
  put both behind its own access control.
- The page grows with the model, to more than a megabyte for fifty entities. It is rendered once and kept in memory.
