# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versioning follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- **Cloudflare port adapters in `@kerangka/adapter-d1` cover consumers, schedules and files.**
  `consumeQueueBatch` and `applyOnce` store a D1 effect and its receipt in one batch; `redriveUnreceived`
  sends again what a queue took and no consumer finished; `dispatchDueJobs` starts one Workflows instance
  per due job; `promoteR2Object`, `readFileRefFromR2`, `reconcileR2Scope` and `purgeR2Object` handle the
  quarantine and verified areas; `assertCloudflareBindings` refuses a Worker with a missing binding.
  The D1 store adds the `_receipts` table and the `_outbox.redrives` column on its first use.
- **A package may declare decision tables**, called by name like those of the model (ADR-0078).
- **A package may offer policies**, as templates of type `policy`. A model takes one with
  `{ "use": "<package>:<name>", "with": { ... } }` under `policies`; one that is not taken has no effect.
- **`kerangka pkg install` fetches the packages that are missing**, with `npm install --save-exact
  --ignore-scripts`, and then locks. `--dry-run` shows the command. `--frozen` writes nothing and fails unless
  `kerangka.lock` matches. `pkg lock` still downloads nothing.
- `pkg list` shows defs, decision tables and policies.
- `pack:public --uidl-runtime <tarball>` bundles a `uidl-runtime` build that is not released yet instead of the
  published copy, and fails unless the package holds exactly that build.
- Studio has an Access canvas (ADR-0079): the access matrix of the compiler, the grant behind each cell, and roles
  that can be added, described, renamed everywhere, and deleted with their places listed first. It needs version
  0.11.0.
- **`evaluateTenantOverlay` in `@kerangka/compiler` serves one tenant a shared model with small additions**
  (ADR-0031): a title, descriptions and optional fields whose names start with `x_`. Everything else is refused,
  and nobody can approve an exception. An overlay names the exact model it was written for, so a tenant moves to a
  new version only after its overlay is evaluated again.
- Studio edits the nodes of an authored page. A node is picked in the preview or in a list, and its component
  props, styles per screen width, visibility, bindings, events and repeat are changed as draft operations. The
  fields and the checks are the editor contract that `uidl-runtime` exports, so this needs its next release.

### Changed

- A generated list offers its status and choice fields as filters when the view declares none, and prints a
  boolean as Yes or No (Ya or Tidak). A decimal that is no amount is grouped with the `decimal` cell format of
  `uidl-runtime`; a runtime without it prints the stored digits.
- A scaffolded list is titled by its entity and a create form as "New x" (Buat x). A record heading never uses
  a hidden field or the tenant field. An entity with no other naming field is named by `nama` or `judul`.
- A transition or action that cancels, rejects, voids or deletes is drawn as dangerous and names its record; an
  action without input asks first. A field's description shows as help, a reference picker says what to select,
  and a computed field follows the line rows where the model declares no sections.
- Studio opens the problems list over the canvas below 1280 pixels, so it no longer squeezes the canvas or
  opens below the page on a narrow screen.
- **Generated pages are easier to read.** Labels use sentence case, and a reference column is named "Customer" and
  not "Customer Name". Lists format amounts, show the status as a badge, leave out the `#` column and say what to do
  next when they are empty. A form shows the field that a workflow owns and no longer lets it be changed; the server
  already refused that edit. A list filters on its choice fields, except one the caller may not read; a transition into
  a state that nothing leaves asks for confirmation first; an email and a number field bring up the right keyboard.
  This needs the `uidl-runtime` release that adds these recipe options.
- Studio has one set of tokens and controls, with visible field borders and larger targets on touch screens. Long
  request flows continue on a second line, and the canvas and the inspector no longer overlap at 1100px and below.
- **A package manifest with a key that nothing reads is refused.** Remove the key, or follow the hint.
- **An installed package whose version your range does not accept is refused** (`PACKAGE_VERSION_MISMATCH`). Run
  `kerangka pkg install`, or change the range.
- **A prefixed name that two packages declare differently is refused** (`PACKAGE_NAME_CONFLICT`). Before, the
  later package took the name over without a word.
- A package is also found in `node_modules` of a folder above the model's.

## [0.10.0] - 2026-12-25

Access rights down to the single field, and a REST API that documents itself: roles that include roles, closed models,
lists under a condition, `PATCH`, a base path, and a reference page at `/docs`. **Upgrade if anyone but you can reach a
server that runs your model.** Six entries under Security close ways to read or change more than the model allows.

This version refuses callers that 0.9.0 let through. To upgrade:

1. Raise the version. A project on `^0.9.0` does not take this one by itself. Raise the engines of the other languages
   with it: an engine of 0.9.0 does not know the `permissions` of a field and answers with all of them.
2. Run `kerangka verify` on the model, and look for `"roles": []`. It let everyone run the action or transition, and now
   lets nobody. Leave `roles` out, or write `"everyone"`, where everyone should.
3. For an action called `create`, `update` or `delete`, check that `permissions` names every role that has to run it.
4. Check that your proxy or host sets the actor headers for `/api/mcp/call` as for the REST routes.
5. Compile the model again if you deploy a compiled one. `kerangka access <model>` then shows who may do what.
6. Look at your clients. The Hono adapter writes a decimal as a string, and a caller who may not read a record gets only
   its key as the answer to a change. In Rust, `accept_write` takes the actor.

### Security

- **An attribute that the actor lacks grants nothing, in `permissions` and in `when`.** Where `update` is granted under
  `team == actor.team`, someone without a team could change the records without one, since a missing value equals
  another. The same held for `create`, `delete`, a `read` that a list cannot evaluate, and the guard of an action or a
  transition, such as `ownerId == actor.id` for a caller without an id. The compiler now adds that the actor has the
  attribute, for all engines (ADR-0077). Compile your models again.
- **A `system` field of a trait stays one when its type has a name.** With a type of `types`, such as
  `{ "type": "Mail!", "system": true }`, the compiler dropped `system` and `immutable`, and a caller could set the
  field. The fields of the standard traits have built-in types and were not affected.
- **An action called `create`, `update` or `delete` asks `permissions` by whichever way it is run.** Run by its name,
  over a route, a tool, a policy or a job, it asked only for its own `roles`, so a caller that `permissions` refused
  could still create, change or delete through it: the TypeScript and Rust engines, up to 0.9.0 (ADR-0064). Such a
  caller is now answered `PERMISSION_DENIED`, also for a `delete` that only marks its record, and `kerangka access`
  shows it. Check in each model with such an action that `permissions` names every role that has to run it, `system`
  for a policy or a schedule.
- **An empty `roles` lets nobody run an action or a transition.** `kerangka verify` says that nobody can run it, and
  every engine let everyone, with or without a role: TypeScript, Go, Rust, Python and Dart, up to 0.9.0. Look for
  `"roles": []` in your models. Without `roles`, everyone may still run it.
- **A tool call to `KerangkaServer` no longer says who is calling.** `POST /api/mcp/call`, which `kerangka serve` and
  `kerangka dev` serve, took `actorId`, `roles` and `tenantId` from the arguments of the call, so whoever could send a
  call could claim any role and any tenant. It now takes the caller from the request, as the REST routes do, and those
  arguments have no effect. In a deployment, check that your proxy or host sets `X-Actor-Id`, `X-Actor-Roles` and
  `X-Tenant-Id` for this path as for the others, and removes what a client sent. A client that named itself in the
  arguments is now refused. In logs, look for calls whose arguments claim roles they should not have.
- **The answer to a change holds only what its caller may read.** A create, an update, an action and a transition
  answered with the whole stored record, also a caller whom `permissions.read`, its condition or the read filter keeps
  from reading it. Such a caller now gets the key of the record, and the events of the answer without their `data`: from
  the REST routes and MCP tools of the Node server, the Hono adapter, and the Go server (ADR-0073). The change itself is
  allowed as before. Look at models where a role may change an entity and not read all of it. An update that moves a
  record out of the read filter, such as one that archives it, is answered with the key too.

### Added

- Serve everything under a path such as `/v1` or `/billing`: `--base-path` on `kerangka serve` and `kerangka dev`, and
  `basePath` on `KerangkaServer` and `createKerangkaHonoApp`. A request outside of it is 404. `kerangka openapi
  --base-path` and `kerangka emit openapi --base-path` say the path in the document (ADR-0074).
- `kerangka serve` and `kerangka dev` serve named queries, `GET /api/{entity}/queries/{name}`, with the answers of the
  Hono adapter.
- `PATCH /api/{entity}/{id}` on the Node server, the Hono adapter and the Go server. It takes a JSON Merge Patch
  (RFC 7396): a field that is left out keeps its value, `null` removes it, an object is merged member by member and a
  list is replaced. Everything else is as for `PUT`, which does not change (ADR-0070).
- **The OpenAPI document says the whole contract.** Each operation says which roles may call it, in words and in
  `x-kerangka-access`, and that a condition, a read filter or a guard applies, without its text. It names the actor
  headers as its security schemes; `securitySchemes` of the generator and of `createKerangkaHonoApp` names others.
- It documents `Idempotency-Key`, `If-Match`, `X-Tenant-Id` and the answer headers, named queries, `PATCH`, the field
  filters of a list, and the problem codes of each operation. Requests and answers have an example, made from the types,
  values, defaults and bounds of the fields. What only the server writes is `readOnly`.
- **A role may include others.** `roles` may be a map, `"manager": { "includes": ["clerk"] }`, and a manager then has
  each grant of a clerk: in `permissions`, in the `roles` of an action or a transition, and in `navigation`. `verify`
  warns of a condition that asks `actor.roles` for an included role (`PERMISSION_INCLUDED_ROLE_MISSED`), since including
  gives the grants and not the name.
- **`"access": "closed"` closes a model.** Nobody may do what it does not mention: create, read, update or delete a
  record, or run an action or a transition without `roles`. Without it a model is open, as before.
- **`"everyone"` says that an operation is meant to be open,** in `permissions` and as `roles`. It works in both kinds of
  model, and `verify` does not warn of it.
- The compiler writes all three out, so no engine changes (ADR-0069). `spec/semantics/permissions.md` specifies access,
  and the documentation has a page about it.
- **A condition for `read` filters lists.** With `"read": { "clerk": "ownerId == actor.id", "admin": true }` a clerk lists
  their own records, in every list, named query, stream and MCP tool. Before, the clerk was refused each of them and only
  read one record at a time. A condition that a list cannot evaluate still works that way, and `verify` says so
  (`PERMISSION_READ_NOT_LISTED`, ADR-0072).
- A `readFilter` and the `where` of a query may ask for a role: `contains(actor.roles, 'admin')`.
- The Go server applies read filters. It refused every read of an entity that has one. A list has the first 100 records
  that the caller may read, and their number.
- A conformance suite, `access`: which records an actor may read, list, change and delete.
- Studio shows who may do what as the model comes out, with included roles, traits and a closed model, and its forms
  have a box for everyone.
- **A field may say who reads it and who sets it.** `"permissions": { "read": ["hr"], "update": ["hr"] }` on a field
  narrows what its entity allows, with roles, a condition per role or `"everyone"` (ADR-0076). An answer leaves the field
  out for a caller who may not read it, on every route, tool and screen. Such a caller cannot filter or sort by it, and a
  search does not look in it. A write that sets it without the right to is 403 and names the field. The Node server, the
  Hono adapter and the Go server do this. Each engine has the question for a host of your own, `canUseField`.
- `verify` warns of a hidden field that a caller may still set (`PERMISSION_FIELD_SET_UNREAD`), and of a computed field
  that tells what a hidden one holds (`PERMISSION_FIELD_DERIVED`). `kerangka access` and `kerangka diff` know fields too.
- The OpenAPI document, JSON Schema and the MCP tools say who may read and set such a field. In them, in GraphQL and in
  the generated types, a required field that not everyone reads is optional in an answer.
- A conformance suite, `field-access`: which fields an actor may read, set and change.
- Both hosts serve an API reference page at `/docs`, made from `/openapi.json`: who may call each operation, its
  parameters, schemas, examples and problem codes, and a form that sends a real request. It is one page with nothing
  to download, and `apiPage: false` turns it off (ADR-0071).
- `kerangka access <model>` shows who may do what: each role, and a caller without one, against each operation,
  action and transition, as text, Markdown or JSON. `accessMatrix` of the compiler gives the same data.
- `kerangka diff` compares what `permissions` allow to each caller, also through included roles and `"access":
  "closed"`. A caller who loses access, or has it only under a condition, is a breaking change; one who gains
  access is named.

### Changed

- `accept_write` of the Rust engine takes the actor where it took the tenant: `Some(&actor)` for `Some("t1")`, with the
  tenant in `actor.tenant_id`. Without an actor it refuses a field that has `permissions` for the write.
- `kerangka diff` reports an action that everyone could run and that now asks for a role as breaking. It said that the
  role gained access. It reports who may run a transition as well.
- **The Hono adapter writes a decimal as the Node server does: a string at its declared scale,** `"12.50"`, where it
  was the number `12.5`. This holds for lists, single records, creates, updates, actions, transitions, named queries,
  record screens and MCP results. A client that reads such a value as a number has to parse it.
- **MCP results of the Node server write decimals as its REST routes do.**
- **The Go engine writes a decimal inside a named type, such as `Money`, as a string,** as the TypeScript engine does.
- A method that a route of an entity does not have is answered 405 with an `Allow` header. The Node server and the Hono
  adapter answered 404.
- `/openapi.json` of a Hono app describes that app: its list answers a page, its transitions are under
  `/transitions/`, and it has no event stream.
- The unused `BearerAuth` scheme and the `401` answers are gone from the document: no host reads a bearer token.
  `ProblemDetails` lists refused values in `errors`, as the hosts send them, not in `invalidParams`.
- **A condition for `read` treats a missing value as a list does, for one record too.** `archived == false` lets a role
  read a record that was never marked, and `team == actor.team` no longer lets someone without a team read a record
  without one. This holds for conditions that a list can evaluate.
- The starters that have roles are closed models. In the `commerce` starter a customer creates and places an order, and
  an admin reads the orders, the invoices and the reservations. Everyone could do all of it.

### Fixed

- **An attribute that the actor does not have equals nothing in a list in the Dart engine too.** `evalFilter` let someone
  without a team have the records without one from `team == actor.team`. It also treats a flag that was never set as
  `false`, as the other engines do.
- **A condition with `null` grants what it says in the Python and Dart engines.** `"clerk": "closedAt == null"` granted
  nothing.
- Studio tells a transition that everyone may run from one that nobody may, and its form has a box for everyone. Before,
  the form wrote an empty list for a transition without roles.
- The transition form of Studio keeps what it does not show, such as `do` and `emit`. It removed them.
- The column form of Studio keeps what it does not show. Saving a column removed the precision of a `decimal(12,2)`, the
  shortest and longest length of a text, and the marks of a trait field.
- The permission form of Studio writes "always" as `true`. It wrote the condition `"true"`, which a list cannot apply, so
  that role could not list the records.
- A list filter on a number or a boolean, such as `?qty=3` or `?urgent=true`, found nothing with the default store: the
  text of the query string was compared with a number. It is read as the type of the field. A text that is no value of
  the type is 400 `INPUT_INVALID`.
- A `where` that is not JSON was ignored and the whole list answered, and one with an unknown operator was a 500. Both
  are 400 `QUERY_INVALID`.
- A named query answered more records than its `maxLimit` when a caller asked for them. Without a `maxLimit` a caller
  may ask for 100, or for `pageSize` where that is larger, and a `pageSize` above 100 is no longer cut to 100.
- A `cursor` that cannot be read was ignored. It is 400 `INPUT_INVALID`.
- A `where` that named a field the entity does not have found nothing, or everything with `!=`. It is 400
  `UNKNOWN_FIELD`. A value compared with a field is read as its type, as a filter is: `"3"` for a number is 3, and a
  text that is no number is 400 `INPUT_INVALID`.
- `kerangka serve` and `kerangka dev` ignored a `sort` with a direction that is none. It is 400, as with the Hono
  adapter, and they accept `-name` for descending as it does.

## [0.9.0] - 2026-12-25

What a model writes once now holds everywhere it is used: types, `defs`, traits, and the rules of a row. **Upgrade if a
trait in your model, or in a package you use, has `permissions`**, or if you rely on `kerangka.lock`: up to 0.8.1 the
former had no effect, and the latter missed a change inside a package.

This version refuses models and records that 0.8.1 accepted. To upgrade:

1. Raise the version. A project on `^0.8.0` does not take this one by itself.
2. If the project has a `kerangka.lock`, look at the packages you use, and run `kerangka pkg lock`.
3. Run `kerangka verify` on the model. It names each mistake that went unread before, with its place, and warns of what
   a model with roles leaves open to every caller.
4. Compile the model again if you deploy a compiled one.
5. Look for stored records that break a rule of a type, of a row or over a computed field. They can still be read, and
   the next change to one is refused until it holds.

### Security

- **The `permissions` of a trait take effect.** The compiler dropped them without a word, and an operation that nobody
  declares is open to everyone. An entity that got its permissions from a trait alone could be read and changed by any
  caller. This holds up to 0.8.1. Look for `permissions` under `traits` in your models, in those of your packages too.
- **The hash in `kerangka.lock` covers the contents of a package.** It covered the name and the version, and not what is
  in a type, a trait or a template, so a package that had changed under the same version passed as the locked one. This
  holds up to 0.8.1. Run `kerangka pkg lock` once, after a look at the packages you use.

### Added

- A trait may hold `permissions`, written as on an entity. Where the entity and a trait, or two traits, say who may do
  the same operation, the model is refused. `"exclude": ["permissions.delete"]` leaves out the one of the trait.
- A file in the `aggregates` folder of a context may declare the `events` of its aggregate.
- `verify` warns of what a model with roles leaves open to every caller: an operation that `permissions` does not
  mention, and an action or a transition without `roles` (`PERMISSION_OPERATION_OPEN`). A read filter or a guard that
  looks at the actor counts as an answer. A model without roles is not asked.
- The JSON Schema of a model describes `permissions`, so an editor completes the operations.
- **`defs` work.** Name an expression once, `"isOverdue": "status == 'sent' && dueDate < today()"`, or a function,
  `"withTax": { "params": ["amount", "rate"], "expr": "round(amount * (1 + rate), 2)" }`, and use it by that name
  wherever an expression stands: in a rule, a guard, a statement, a query, a policy, a type, a trait. The document, a
  context and a package may declare defs. The compiler writes each use out, so no engine changes.
- `kerangka expand` prints types, queries, policies, schedules and decisions as well.
- OpenAPI, JSON Schema, AsyncAPI, GraphQL, the MCP tools, client code and generated forms describe a named type field by
  field. They called a value of one a string, or anything.

### Changed

- **A value is held to its named type.** A value of an object type, such as `Money`, takes no key besides its fields.
  Each field is checked, in a list, in a row and in another type as well, and the rules of the type run. All of it was
  accepted before. The defaults of a type are filled in. A record that already holds a value that its type does not
  allow cannot be updated until you correct the value. This holds in the TypeScript, Go, Rust, Python and Dart engines.
- **The input of an action is checked against its declared types when it is sent,** by the TypeScript and the Rust
  engine. A wrong one is refused with the code that a field would give.
- A mistake in `types` is refused when the model is compiled: an unknown key or field type, a rule on a field that is
  not there, a cycle, a name that an entity or a built-in type has.
- A mistake in `defs` is refused when the model is compiled: a syntax error, a def that uses itself, a name that a field,
  a function or a decision table has. Nothing read `defs` before.
- The linter counts a def as used where an expression uses it, not where its name appears in some text, and measures an
  expression as you wrote it.
- `types` in the compiled model has another form, and holds only the types that are in use. Compile your models again.
- On PostgreSQL a new table has a `JSONB` column for a value of an object type. A database that you have keeps its
  `TEXT` column, and works as before.
- **`permissions` takes `create`, `read`, `update` and `delete`, and nothing else.** A misspelled operation, or the name
  of an action or a transition, was accepted and had no effect: the operation it was meant to close stayed open. An
  action and a transition name their `roles` themselves.
- The condition of a permission is checked when the model is compiled. One that cannot be read granted nothing at run
  time; one that names a field that is not there could let everyone through, as `ownr != actor.id` did.
- `verify` fails when a permission or an action names a role that `roles` does not list, as it did for a transition
  (`PERMISSION_UNKNOWN_ROLE`). `system` needs no entry, for the host is `system` when it runs a timer.
- The examples and the `dashboard` starter say who may do what. `kerangka serve` on one of them answers 403 to a caller
  without a role.
- **What nothing reads is refused in a trait and in a context as well,** as it was in the document: an unknown key, a
  value of the wrong form, a rule without a check, a name in `defaults` or `exclude` that means nothing. `"traits":
  "owned"` is refused too, for it used no trait; write a list. Such a model compiled before, without the part in
  question. The report names the file and what was meant.
- A `.kerangka.json` file directly in the folder of a context is refused unless it is `context.kerangka.json`, for
  nothing reads it. An aggregate belongs in `aggregates`.
- Two contexts that declare the same entity, event, decision, trait or query in different ways are refused. Before, the
  one that was read last won.
- `kerangka.lock` has version 2. A project that has the file is refused until `kerangka pkg lock` writes it again. A
  lockfile that is no valid JSON, or that has no hash for a package, is refused too. Before, it was passed over.
- **A row is held to the rules of its entity.** The rules and invariants of an embedded entity are now asked of each of
  its rows, so a record that was accepted before may be refused. An action or a transition asks the rules of the rows in
  a field that it changes, and the invariants of every row. Go, Python and Dart do this as far as each of them evaluates
  rules.
- **Computed fields that read each other in a circle are refused** when the model is compiled, and so is one that reads
  itself (`COMPUTED_CYCLE`). Such a field was always empty, or came from a value that a caller had sent.

### Fixed

- **A rule over a computed field is asked about the value that is stored.** `KerangkaServer` and the Hono adapter asked it
  before they computed the field. A create was always refused, and an update was judged by the value from before the
  change: one that broke the rule was accepted. Actions were right, and so was the Go server. Look for records that
  break such a rule: the next write to one is refused until it holds.
- **A scalar type works.** `"Score": "integer >= 0 <= 100"` was taken for an object, so a score of 50 was refused. A field
  of it is now a field of the base type with the bounds of the type, and may narrow them. Its column was `TEXT`. The
  stores read it as a number, and `kerangka db diff` writes the change of the column.
- The rule of `Money` in `@kerangka/std` called a function that does not exist. It never ran, so nobody saw it.
- A trait takes the whole field shorthand: bounds, the values of an enum and a default, such as `"int! >= 0 = 5"`.
- An entity that writes both `traits` and `uses` gets the traits of both.
- **A key that the server makes is a value of the type of the key.** A record that came without a key got one such as
  `order_123e4567-…`, also where the key is a `uuid` or a number, so the first update of the record was refused. In the
  Hono adapter it was a UUID key that had this. A policy or a schedule that creates a record with a `uuid` key made
  nothing. Where the key is a number, a policy or a schedule has to give it, and says so if it does not.
- A computed field of an embedded row was never computed, so the value that a caller sent was kept and totals read it. It
  is now computed in the row before the record reads it. Go, Python and Dart compute only the kinds of compute that they
  compute on a record.
- **A computed field may read one that is declared after it.** It was computed first, so it was empty in a new record, and
  in a change it came from the value that was stored or sent. The compiled model now says the order, in `computeOrder`,
  and the TypeScript and the Rust engine follow it. Compile your models again.

## [0.8.1] - 2026-12-25

In the app page a refused action looked as if it had worked; now it looks refused. New Flutter projects start on the
current runtime. Nothing changes for a model, a server or a database. A project on `^0.8.0` takes this version with its
next update.

### Changed

- A new Flutter frontend of `kerangka scaffold`, and that of the polyglot example, asks for `uidl_flutter` `^0.7.0`. It
  places the children of rows and bars where the document says, and shows the icon of a badge. A project that you have
  keeps its version until you raise it.

### Fixed

- The app page shows the message of an action that failed as a failure: an exclamation mark in red, where it had the
  green check of a confirmation. A screen reader says it at once. A test that looks for this message by the role
  `status` needs `alert`. The app page, Studio, the projector, the kitchen sink, the React example and new React
  projects run on `uidl-runtime` 0.4.2.

## [0.8.0] - 2026-12-24

A security release for code that calls the TypeScript engine itself. **Upgrade if your code calls `run`, `plan` or `can`
with input from outside.** Before you do, look for calls with an actor alone after the record, as "Changed" says. An
application that runs on `KerangkaServer` or the Hono adapter and does not call the engine itself behaves as with 0.7.0.
Nothing changes for a model or a database. A project on `^0.7.0` does not take this version by itself: raise it there.

### Security

- **An input that stands alone after the record names no caller either.** The TypeScript engine let an actor stand there,
  so `run("Invoice.send", record, input)` took an input with `roles` for the actor. A host of your own that calls `run`,
  `plan` or `can` in this way with input from outside let that input name its own roles. This holds up to 0.7.0.
  `KerangkaServer`, the Hono adapter and the command line do not call the engine in this way.

### Changed

- **What follows the record is the input, always.** `can`, `plan` and `run` of the TypeScript engine no longer take an
  actor there. Give the input first, `{}` where there is none: `can("Invoice.send", record, {}, actor)`. Look for calls
  with an actor alone before you upgrade. Such a call now runs without an actor: an operation that asks for a role
  refuses it, and one that asks for none runs with an empty `actor`.

## [0.7.0] - 2026-12-24

A security release. **Upgrade if your application runs on `KerangkaServer`, or calls the TypeScript engine with input from
outside**, and it can be reached without a signed-in caller: up to 0.6.0 such a request could name its own roles. Before
you upgrade, look for an action called `delete` in your model. From now on it deletes the record, as "Changed" says.
Nothing changes for a database. A project on `^0.6.0` does not take this version by itself: raise it there.

### Security

- **The input of an action never says who calls it.** The TypeScript engine took an input with a `roles` property for the
  actor of a call that had none. `KerangkaServer` gives the body of a request to a declared action, so a request without
  an actor ran the action with the roles that its body named. So did a call to `run`, `plan` or `can` in a host of your
  own that has input from outside and no actor. This holds up to 0.6.0. Transitions, `create`, `update` and `delete` of
  `KerangkaServer`, and all of the Hono adapter, refused such a caller. The engines in the other languages take the actor
  by itself and were not affected.

### Added

- `expectedVersion` in the `delete` of a `StorePort`, as in its `update`. The three stores of Kerangka check it. A store
  of your own that ignores it works as before; the certification kit in `@kerangka/ports/test-kits` asks for it.
- `Engine.deletesRecord` tells a host whether a run of an action deletes its record.

### Changed

- **An action called `delete` deletes the record.** Asked for by its name, at `/actions/delete`, by its MCP tool, by a
  timer, a schedule or a policy, it answered with success and the record stayed. So a schedule that runs `Draft.delete`
  deleted nothing where the model gives that `delete` a guard. The caller needs `permissions.delete` for it, as for
  `DELETE`. An action whose statements change the record itself, such as one that marks it, leaves it there as before.
- `can`, `plan` and `run` of the TypeScript engine tell the input, the actor and the options by their place. An actor may
  still stand alone after the record, as in `can("Invoice.send", record, actor)`. With anything after it, such as the
  time, the input comes first: `run("Invoice.send", record, {}, actor, { now })`.

### Fixed

- An action may have an input called `roles`. The engine lost the whole input where it had one.
- An actor without `roles`, such as `{ id: "ana" }`, is the actor. The engine read it as options, so `actor.id` was empty.
- A delete removes the record that its permission and its guard were decided on. A record that another request changed at
  the same moment was deleted all the same, so a draft that had just been sent could go although the model lets nobody
  delete a sent one. `KerangkaServer`, its background jobs and the Hono adapter now decide again on the record as it is.
- `get` of the `MemoryStore` no longer finds a record that was deleted with `soft`, as in the stores for SQLite and
  PostgreSQL. The Hono adapter answers 404 for one by its id over each store; over this one it was 403.

## [0.6.0] - 2026-12-24

The MCP tools of the Hono adapter work, by the rules of its routes. Nothing changes for a model or a database. **Read
the first entry of "Changed" before you upgrade an application on the Hono adapter where an assistant can reach
`/api/mcp/call`**, because the tools change and delete records from now on. A project on `^0.5.0` does not take this
version by itself: raise it there.

### Added

- `mcpToolTargets` and `mcpActionInput` in the compiler, for a host that answers MCP calls itself: what each listed tool
  does, and to which entity, and the input of an action.
- `sort=createdAt:desc` on the lists of the Hono adapter, as on those of `KerangkaServer`, next to `sort=-createdAt`.

### Changed

- **The MCP tools of the Hono adapter work.** It listed them and answered each call with a 404, so an assistant could do
  nothing. A tool now does what the route for the same thing does: it asks for the same permissions, roles, conditions
  and tenant, stores the change, and sends the events and effects. Who calls is the principal of the request, as
  everywhere in this adapter; no argument names a role or a tenant. A refusal is in the result, with `isError`, as from
  `KerangkaServer`. The older form `Entity.operation` still runs on the record in the call and stores nothing.
- An action that fails over the Hono adapter says why in `detail`, such as the field that is wrong. It repeated the code.

### Fixed

- The tool `list_<entity>` of `KerangkaServer` lists in the order that `sort` names. It ignored it.

## [0.5.1] - 2026-12-24

Four fixes to the MCP tools of `KerangkaServer`: delete works, an action gets its input, a name may hold an underscore,
and a change shows in an open list. A project on `^0.5.0` takes this version with its next update. **Read the first
entry if you connect an assistant**, because it can delete records from now on.

### Fixed

- The MCP tool `delete_<entity>` deletes the record. `KerangkaServer` listed it and answered that it is not recognized.
  It asks for what `DELETE /api/<entity>/<id>` asks for: the permission, the roles and the `when` of a `delete` that the
  model declares, and the tenant. An assistant that you connect can now delete what these let it delete, for good.
- An update, an action or a transition over MCP reaches the change stream of its entity, so a list that is open in a
  browser shows it, as after a change over REST. Only a create did.
- An action by MCP tool takes its input as the tool describes it, in `input`. The server looked for the fields beside
  `id` only, so an assistant that kept to the description ran the action without them. Both ways work now.
- An action or a transition with an underscore in its name, such as `mark_paid`, runs by MCP tool. The answer was that
  the entity is unknown.

## [0.5.0] - 2026-12-24

The server does what a model says about the records that follow from others: it runs `policies`, it stores what a
`create` statement makes, and an action called `create`, `update` or `delete` holds for every such request. A model that
has none of the three works as before, and no database changes. **Read "Changed" before you upgrade a model with such an
action**, because it now refuses callers that 0.4.0 let in, and `enablePolicies` if your own code reacts to
the events. A project on `^0.4.0` does not take this version by itself: raise it there.

### Added

- **The server runs the `policies` of a model** (ADR-0063). An event was emitted and nothing followed: in the `commerce`
  example an order was placed, and no invoice was made. Now the reaction is stored with the change that emitted the
  event, runs once on however many servers, and is tried again after a failure. It runs as `system`, in the tenant
  of the event. `kerangka serve` and `kerangka dev` do it, and a `KerangkaServer` of your own with
  `enableSchedulerRunner: true`.
- `enablePolicies` on `KerangkaServer`, for a host that divides the work: `true` on a server that leaves the jobs to
  another one with the same store, `false` where your own code reacts to the events. **If it does so today, set
  `false` before you start the new version**, or each event is answered twice.
- `kerangka verify` warns with `POLICY_NO_TARGET` about a policy that names no record to run on.

### Changed

- **An action called `create`, `update` or `delete` holds for every such request** (ADR-0064). In the `commerce` example
  the `create` of an invoice is for `system`, and `POST /api/invoice` still made one for anyone, because it read
  `permissions` only. Now the roles and the `when` of the action count too, over REST and MCP, in `KerangkaServer` and
  in the Hono adapter, and a create runs what the action does and emits. **Before you upgrade, look for such actions in
  your model:** who creates, updates or deletes these records needs a role of the action, and where `permissions` name
  roles, one of those as well.
- `canOperate` answers for the roles of such an action, in the TypeScript, Go, Python, Rust and Dart engines. The Go
  server runs no actions, so it answers 501 where one has more than roles: a guard, or for a create also statements
  or events.
- OpenAPI, the MCP tools and GraphQL describe the inputs of a declared `create` with the fields of its entity.
- `kerangka verify` and Studio point out a form that is shown to a role which a declared `create` does not name.

### Fixed

- **What a `create` statement makes is stored** (ADR-0064). An action or a transition with one answered 200 and the
  record was gone, in `KerangkaServer` and in the Hono adapter. It is stored with the change of the run, or neither
  is, in the tenant of the run. It has the defaults of its entity, also in the Rust engine.
- A schedule that runs a `create` which the model declares makes the record. It did nothing.
- In the `commerce` example and starter `orderId` is a text, as the key of an order is. It was a `uuid`, so the
  invoice of an order could not be stored.

## [0.4.0] - 2026-12-24

The forms that Kerangka writes can be sent, in new React and Flutter projects, and the figures of a dashboard fit a
phone. Nothing changes for a model, a server or a database. A project on `^0.3.0` does not take this version by itself:
raise it there. For the forms of an existing project, see the entries below.

### Added

- A form that `kerangka uidl` or `kerangka scaffold` writes has a Save button, so its fields can be sent. The button
  submits the form, which hands `<entity>.save` to your `commandHandler`, or on Flutter to `onCommand`, and so does the
  Enter key. It rests while that runs, and the outcome is in `state.mutation`, as for a transition. A form in which nothing can be changed has none.
  In an existing project, write the screens again. If an overlay of yours adds such a button, take it out, or
  change this one: its id is that of the view with `-save` behind it.

### Changed

- The figures of a dashboard stand side by side as far as there is room for 180 pixels each. They were in one row
  however many there were, so on a phone a long figure ran into the next one. They still take one row where they fit
  in it.
- The app page, Studio, the projector, the kitchen sink, the React example and what `kerangka scaffold` writes run on
  `uidl-runtime` 0.4.1.

### Fixed

- A new Flutter frontend of `kerangka scaffold`, and that of the polyglot example, asks for `uidl_flutter` `^0.6.0`. It
  asked for `^0.3.0`, which does not send a form and lets the rows of a form run past the edge of a phone.
- Its page scrolls, so the end of a form that is higher than the window can be reached. In an existing project, raise the
  version in `pubspec.yaml`, and put a `SingleChildScrollView` around the `UidlRenderer` in `lib/main.dart`.

## [0.3.1] - 2026-12-24

The npm package 0.3.0 holds an app page and a Studio preview that were built with an old `uidl-runtime`. This
release replaces it, and `^0.3.0` takes it. It also repairs the screens that Kerangka writes for React. Nothing
changes for a model, a server or a database.

### Changed

- The app page, Studio, the projector, the kitchen sink, the React example and what `kerangka scaffold` writes run
  on `uidl-runtime` 0.4.0. A document that shows more than 100,000 nodes is refused there; no screen that Kerangka
  makes comes near it.

### Fixed

- The app page and the preview of Studio in the npm package 0.3.0 held `uidl-runtime` 0.2.1, not the 0.3.0 that
  this file says. A document there still saw `server` for a failure with a code of its own. The package is now
  refused when the installed packages are not the locked ones, or when a page was built with another runtime.
- What is typed into a screen that `kerangka uidl` or `kerangka scaffold` writes for React arrives. The fields of
  a form kept their old value and saving sent the form without the change; the search and the page controls of a
  list did nothing. These screens write `state.form.title`, which `uidl-runtime` read as another place than the
  binding of that name up to 0.3.0. An existing project needs `uidl-runtime` `^0.4.0`.
- The search field of such a list shows what is typed. It had no `value`, so it emptied itself at each key, and
  the list was searched for the last one. In an existing project, write the screens again, or add
  `"value": { "$bind": "state.search" }` to the `props` of the field.

## [0.3.0] - 2026-12-24

What a model asks for is done now, or refused with a code. Several parts of a model were passed over in
silence before: a schedule, a timer with a duration that is none, the condition of a policy, a filter with a
misspelled name. If you use the Go or the Python engine, upgrade: a guard there did not know who acts. The
format of a model is unchanged: it still starts with `"kerangka": "0.1"`.

### Upgrading from 0.2

`^0.2.0` does not take this release, so ask for `^0.3.0`. Each point has its entry below.

- **Models.** Run `kerangka check` on yours first. A model that names a field, an entity or an operation that
  does not exist, has a key in a statement that nothing reads, or a duration, a cron expression, a hit policy
  or a time zone that is none, compiled before and is refused now. Every schedule needs a `for`.
- **Schedules run.** A model with `schedules` did nothing with them. `kerangka serve` and `kerangka dev` run them
  now, so read them before you start the new version. A policy with a text in `when` runs only when that holds.
- **Lists.** Where a value can be missing, look at `<`, `<=`, `== null`, `!= null` and at comparisons with the
  actor in every `readFilter`, query and `where`: they can give other records.
- **Time.** `today()` and cron expressions go by `meta.timezone`. Without one it is UTC, as before.
- **Databases.** The tables of the outbox and of the timers are upgraded by themselves. In a model with
  `multitenancy`, `unique` changes only when `initSchema` or the output of `kerangka ddl` runs again on
  PostgreSQL, and when the table is built again on SQLite. Stop the servers of 0.2.0 before you start the new ones
  where an event or a timer must not be done twice.
- **Events.** One whose handler fails comes again, so a handler takes the same `metadata.id` twice. Servers that
  share a store need the same subscriptions.
- **Go and Python.** In Go, call `TransitionAs` where a guard reads more of the actor than its roles. In Python,
  `validate` checks rules and invariants, and what the engine cannot evaluate is refused with a code that ends
  in `_UNSUPPORTED`. The README of each SDK lists what its engine leaves to the reference engine.

### Security

- **A guard in the Go and Python engines knows who acts.** It was evaluated without the actor, so with
  `actor.id != createdBy` the author of a document could approve it. In Go, `TransitionAs` takes the whole actor, and
  the server uses it. `Transition` still takes the roles alone, and answers `GUARD_UNSUPPORTED` to a guard that reads
  anything else about the actor.
- A guard or a permission in the Go and Python engines that depends on a computed field they do not compute is
  refused. `!locked` held on such a field. An actor attribute that is a list, `actor.roles` too, works with `in`,
  `contains` and `len` in Go.
- **`kerangka check` reports a name that does not exist in a `readFilter`, a query or a policy.** With
  `"readFilter": "!archivd"` a list showed every record, and a query with `wehre` for `where` did too. A field, an
  entity or a key that is not there is refused now, so a model with such a mistake has to be corrected before
  it compiles.
- **A list treats a missing value as the specification says**, in a `readFilter`, a query and a `where`.
  Three answers change:
  - `team == actor.team` keeps no record for an actor without a team. It kept the records without one.
  - `stock < 5` and `stock <= 5` leave out the records without `stock`. Write `stock < 5 || !isSet(stock)` to
    keep them.
  - `owner == null` keeps a record without `owner` also when it was never written, and `owner != null` leaves
    it out.
- A read in the Python engine is narrowed by `multitenancy.field`, and refused without a tenant for an entity with the
  trait `std:tenantScoped`.
- An MCP tool call that fails for a reason inside the server no longer answers with the text of that error, which
  could name a file or a statement. The server logs it, and so does the Hono adapter.

### Added

- **A model declares the indexes of its lists** (ADR-0060): `"indexes": ["email", ["status", "-dueDate"]]` on an
  entity. The generated schema has them, with the tenant first where there is one, and `kerangka db diff`
  creates and drops them. On 500,000 records a filtered page took 0.4 ms instead of 22.5 ms. On a large
  PostgreSQL table, build a new index with `CONCURRENTLY` before you start a server with the new model.
- **The server runs the `schedules` of a model** (ADR-0061). They were checked and then ignored. A schedule names
  an operation and the records it is for: `{ "cron": "0 1 * * *", "run": "Invoice.remind", "for": "due < today()" }`.
  `for` is required, so a schedule without it no longer compiles: `"for": "true"` is every record. Each run
  happens once on however many servers. `kerangka serve` and `kerangka dev` do it, and a `KerangkaServer` of your own
  with `enableSchedulerRunner: true`.
- `kerangka serve` and `kerangka dev` take `--host`, and `--port 0` for a free port. `KerangkaServer.port` says which
  one it became.

### Changed

- **In a model with `multitenancy`, a `unique` value is unique within its tenant** (ADR-0062), as a key is. It was unique
  across all tenants, so a second tenant could not have an invoice `INV-1`, and heard that someone else had it.
  A PostgreSQL database changes when `initSchema` or the output of `kerangka ddl` runs again; an SQLite table has to be
  built again. A `StorePort` of your own has to do the same, in Go too. If you relied on a value that is unique
  across tenants, add an index for it by hand.

### Fixed

- **`kerangka db diff` writes what a column accepts.** An enum value that is added or removed, a `min` or `max`, a
  field that becomes `unique` or stops being it, another target of a reference and, on PostgreSQL, a default gave no
  step at all, so the database refused what the model allowed. A reference that is added gets its foreign key now. One
  that an earlier migration added has none: `ALTER TABLE "item" ADD CONSTRAINT "fk_item_customer" FOREIGN KEY
  ("customer") REFERENCES "customer" ("id")` adds it, with the tenant column first on both sides where there is one.
- `kerangka db diff` refuses a change of the tenant column or of a key. It said that nothing had changed.
- A migration for SQLite can add a `unique` column. SQLite refused the statement.
- `MemoryStore` refuses a reference to a record of another tenant, as a database does.
- A duplicate key in a model with tenants names the key as its field. It named the columns `org_id, id`.
- A transaction of `SqliteStore` takes the write lock when it starts. One that read before it wrote failed at once
  with `database is locked` when another process had written in between.
- `PostgresStore.initSchema({ schema })` refuses a pool whose connections do not look in that schema. The tables
  were created, and then most queries did not find them.
- A default that only the engine can work out, such as `actor.id`, is no longer the default of the column. A row
  written without the engine got the text `actor.id` as its author.
- **Several servers on one store do each event and each timer once** (ADR-0059). Every server that polled
  delivered every pending event and ran every due timer: with three servers, 100 events were delivered 297
  times. A server now claims its work first, for 60 seconds unless `leaseMs` says otherwise, and the work
  of a server that stops is taken over after that. `PostgresStore`, `SqliteStore`, `MemoryStore` and the two
  schedulers claim. A `StorePort` or `SchedulerPort` of your own works as before until it has the new
  optional methods. The `_outbox` and `_timers` tables get four columns and an index by themselves.
- **An event whose handler fails is no longer lost.** It was marked as dispatched. It stays in the outbox now
  and is delivered again after a second, then two, up to five minutes, by a server that polls: call
  `startPolling` also where events are delivered as they are published. All handlers get it again, so a
  handler has to take the same `metadata.id` twice. `onError` of `DatabaseOutboxBus` hears of each failure.
- A failed timer waits in the same way. It was tried again at every poll.
- `DatabaseOutboxBus.startPolling` no longer starts a poll while the last one still runs. A handler slower
  than the interval was called again and again for one event.
- An event with a text as its payload is stored and read back as that text. PostgreSQL refused it, and
  SQLite stored it in a form that made every later poll fail.
- A migration for SQLite that drops a reference drops its index first. SQLite refused it.
- `PostgresStore.initSchema` can run on several servers at once. One of them failed when they started
  together on an empty database.
- **What a model asks for is done or refused, and no longer passed over.** `kerangka check` now reports a
  timer, a task or a transition whose duration is none (`"3 days"` for `"P3D"`), a timer at a field the
  entity does not have, an `onOverdue` or an `action` that names no operation, a schedule without a cron
  expression that comes round, a decision table with a hit policy, a key or a column that does not exist,
  and a `readFilter` that is not written as text. Each of them compiled before and then did nothing, so a
  model with such a mistake has to be corrected before it compiles. The engine refuses the same in a model
  that was not compiled, with `TIMER_INVALID`, `STATEMENT_UNKNOWN` or `READ_FILTER_NOT_COMPILED`.
- **`kerangka check` reports a key in a statement or a timer that nothing reads.** With `{ "set": {...}, "when": "..." }`
  the field was set always, `args` in place of `with` called the extension without its input, and a timer with
  `run` in place of `action` ran the operation it stands in. A `set`, `append`, `remove` or `create` that is no object is
  reported too.
- A field or an `element` of a list that is written as a number, or an `element` as a text, is reported with its
  place in the model. The compiler ended with a `TypeError`.
- An operation is refused when a cell of it asks a decision table that does not decide. The text of the
  call, `tierOf(total)`, was stored in the field.
- **The `when` of a policy decides whether it runs.** Written as text, such as `"event.amount > 100"`, it was ignored,
  and the policy ran for every event.
- `spec/kir.schema.json` describes the compiled model as it is. It refused every model the compiler wrote. Its
  `$id` is the address that a compiled model names.
- `kerangka add query` writes a query that runs, on the first entity of the context. It had keys that nothing reads.
- A decision table with the hit policy `collect` answers an expression with a list. It was no value at all.
- A decision table with periods, asked by an expression, decides with the `now` of the operation. It used
  the time of the clock. `Engine.compute` takes a `now` too.
- A timer statement can wait for the moment a field holds: `{ "timer": { "at": "sendAt" } }`. It did nothing.
- The `schedules` of a context are part of the compiled model. They were left out.
- `kerangka decisions import` refuses a hit policy that does not exist, and a table whose versions would hide
  the imported rules.
- The Rust engine does the same for cells, timer statements, and tables with periods.
- **`kerangka serve` serves.** Without `--stdio` it started a server and ended at once. It runs until it is stopped
  now, and listens on `localhost` unless `--host` says otherwise, because it takes the actor from a header.
- `today()` is the date in the `meta.timezone` of the application, and cron expressions go by its clock. Both used
  UTC, so in Jakarta `today()` was yesterday until 07:00. A `meta.timezone` that does not exist is refused.
- `scheduleCron` runs its job each time it is due, until it is cancelled. In memory the job was never due, and
  over a store it ran once, after a minute. It takes a `timezone`.
- `DatabaseOutboxBus` delivers an event that is published in a transaction once that is committed. Its handlers
  heard of it before, and also when the transaction was then undone.
- A job that a timer or a schedule starts tells the change stream of the record. A refusal of the model is
  logged once and not tried again.
- `KerangkaServer.start` fails when the port is taken. It never answered, and the error ended the process.
- The Go and Python engines raise the events in the `emit` list of a transition. They left them out.
- A list condition in the Go and Python engines treats a missing value as the specification says, and a `readFilter`
  that is no condition, such as `false`, is refused with `READ_FILTER_NOT_COMPILED`. It was ignored.
- `today()` follows `meta.timezone` in the Go, Python and Rust engines too.
- **The Python engine runs what a model asks for, or refuses it.** A `set` stored the text of an expression, the data of
  an event kept the names of the fields in place of their values, and other statements were skipped. It evaluates
  what the Go engine does of those now, and answers `STATEMENT_UNSUPPORTED` or `STATEMENT_UNKNOWN` to the rest. Its
  `validate` checks rules and invariants, a transition checks invariants, and a default of `now()` or `today()` is that
  moment and not its text. What it cannot evaluate is `RULE_UNSUPPORTED`, `INVARIANT_UNSUPPORTED` or `DEFAULT_UNSUPPORTED`.
- **A condition that a list cannot evaluate is refused by `kerangka check`**, with `READ_FILTER_INVALID` or
  `QUERY_WHERE_INVALID` and its place in the model. `len(tags) > 0` or `status == lower('OPEN')` compiled, and
  then every list that found a record failed. `!archived`, `isSet(owner)`, `qty > -5` and `actor.isAuditor` failed
  in the same way and work now.

## [0.2.0] - 2026-12-23

A server of 0.1 let a caller read and write more than the model allows. Upgrade any server that a caller
you do not trust can reach. The format of a model is unchanged: it still starts with `"kerangka": "0.1"`.

### Upgrading from 0.1

`^0.1.11` does not take this release, so ask for `^0.2.0`. Each point has its entry below.

- **Requests that were accepted and are refused now.** A field the entity does not have, a write of the
  workflow state or of the key, a value outside the bounds of its field in a transition or an action
  (`422`), a tenant-scoped write without a tenant (`403`), a second record with the same key or `unique`
  value (`409`) and a body over 1 MiB (`413`).
- **Models.** Run `kerangka check`, `kerangka verify` and `kerangka test` on yours. Look at a rule that
  compares a blank field with `""` (it is `null` now), a decision table with a range over a field that can
  be missing, a date written as anything but ISO 8601, and an entity whose only key was an optional
  `unique` field: its key is `id` now, which changes the generated schema.
- **Numbers.** A value exactly halfway rounds to the even digit, and a decimal too long for a JavaScript
  number comes back as text.
- **Databases.** Records of 0.1.11 are read, filtered and sorted as they are, and `initSchema` adds the
  columns that are new. It does not change the type of a column: the `float` and `json` columns of 0.1.11
  were text, and stay so until you change them. The entry on `float` and `json` fields has the statements
  for PostgreSQL, and the one case in which you have to run them first.
- **Keys.** An `id` that a request sends for an entity with another key, such as `number`, is no longer
  stored. SQLite kept it in a column of its own.
- **Code.** Compile a model before you load it into an engine, since a guard in source text is refused. A
  store of your own throws `UniqueConstraintError` for a value that is taken. A `switch` over
  `DataErrorCode` has two more values. Types made by `kerangka codegen` have to be made again, and some
  have other names. The Rust `SidecarClient` is gone.

### Security
- **A computed field no longer keeps the caller's value when it cannot be computed.** Where two rows of a
  `unique` decision table matched, or no version covered the date, the engine left the field as it came,
  so a caller could choose the outcome the table was to compute. The operation is now refused with the
  code of the table (`UNIQUE_VIOLATION`, `EFFECTIVE_VERSION_GAP`), as it was already when no row matched.
  `run`, `plan` and `can` answer with that code in place of an exception, `compute` throws a
  `DecisionError`, and both servers answer `422`, not `500`. After any other failure, such as a division
  by zero, the field is null, so a `required` one refuses the record.
- **A record of another tenant is not read through a model that only declares the field.** The
  PostgreSQL store ignored the tenant of a request when the model has a `tenantId` field and no
  `multitenancy`, where the memory and SQLite stores apply it. It does now, and also without a model.
- **A timer runs on the record of the tenant that set it.** The scheduler dropped the tenant, so where
  two tenants have a record with the same key, the timer of one could move the record of the other,
  and a cancelled one could cancel both. `ScheduledJob` has a `tenantId`, and `cancelByTarget` takes
  one.
- **A decision row with a range no longer matches a value that is missing.** In the TypeScript engine a
  cell such as `[0..100]` let every value through that is no number, so a table that approves small
  amounts approved a record without an amount. A range that starts below zero, and a text that starts
  with a parenthesis such as `(none)`, matched every value. A missing value is now inside no range,
  and a negative range is read as the range it names, which the Go and Python engines never matched.
  **Check a table with ranges whose input can be missing**: it now falls to the next row, or answers
  `DECISION_NO_MATCH`. The new `decision-tables` conformance suite runs on all three engines.
- **A field name from a request can no longer change a statement.** The SQLite and PostgreSQL
  adapters wrote the names of filters, sorts and body keys into SQL as they came, so a crafted
  query parameter could read the records of another tenant and a crafted body key could run DDL.
  On SQLite an undeclared property also added a column. Every identifier is now resolved through
  the model and quoted, and a name that is neither declared nor an ordinary identifier answers
  `400 UNKNOWN_FIELD`. Upgrade any server that a caller you do not trust can reach (ADR-0056).
- **A caller sets only the fields that are its to set.** Writing the workflow state through a
  `PUT` or a `POST` skipped the transition, its roles and its guard, and on the Node server a body
  could move a record to another tenant. A create now starts in a starting state, and an update of
  the state or the key answers `422` with `READ_ONLY_FIELD`; another tenant answers `403`. What a
  store or a trait keeps, such as `version` and `createdBy`, is ignored. The same holds for MCP
  (ADR-0056).
- **An idempotent answer is replayed only to the caller that earned it.** The Node server kept
  answers under the `Idempotency-Key` alone, so another tenant or actor that sent the same key was
  given the record. The key is now kept per caller, a reused key with another payload answers
  `422 IDEMPOTENCY_CONFLICT`, and one still in progress `409 IDEMPOTENCY_IN_PROGRESS`, as the Hono
  adapter does.
- **The change stream of the Node server checks who is listening.** `GET /api/{entity}/events`
  answered anyone. It needs the permission to read, and sends only the events of the caller's
  tenant that pass the read filter.
- **An unexpected failure no longer shows its message.** Both servers answer `500` with a general
  text in place of the message of the database or the driver.
- **The reference server of the Go SDK holds the same boundary.** A write of the workflow state, of
  the key on an update, or of an undeclared field answers `422`; another tenant answers `403`; what
  the server keeps or computes is ignored. A tenant-scoped entity is read and written only in the
  tenant of the request, and needs one (`403 TENANT_REQUIRED`). A create no longer replaces the
  record that has its key (`409 NOT_UNIQUE`), a body over 1 MiB answers `413` (`MaxBodyBytes`), and
  a failure of the store answers `500` without its message. A custom `ports.StorePort` must return
  the tenant property of a tenant-scoped record, and `ports.ErrNotFound` and `ports.ErrNotUnique`
  where they apply (ADR-0056).
- **The Go SDK holds a record to its rules and invariants.** `Validate` checked the fields alone, so
  the Go server stored a record that a rule or an invariant of the model forbids. It now evaluates
  both, with versioned rules, and answers `422` with `RULE_FAILED`, `INVARIANT_FAILED` or the code of
  what went wrong, and the `id` of the rule in `errors`. A transition that would break an invariant is
  refused too. The Go evaluator covers part of the expression language: a write that a rule or an
  invariant outside it applies to answers `501 UNSUPPORTED` and stores nothing, where it used to be
  accepted. The table in `sdk/go/README.md` says what is covered (ADR-0008).
- **The Go SDK holds a field to its type, its bounds and its format.** `Validate` checked `required`,
  decimals and enums alone, so the Go server stored text in an `int` field and a value outside `min`
  and `max`. A create or an update now answers `422` with the codes of the reference engine, also
  for a row of an embedded entity. A blank is no value for a type that has none, and a number sent as
  text is stored as a number. The code for a value outside an enum is `INVALID_ENUM_VALUE`; it was
  `INVALID_ENUM`. A stored record that breaks its model is refused at its next update until the value
  is corrected (ADR-0054).
- **The Go SDK keeps the value of a `unique` field to one record.** Only the key was unique. A create,
  an update or a transition that would repeat the value of another `unique` field now answers
  `409 NOT_UNIQUE` with the field. A custom `ports.StorePort` must return the new
  `ports.NotUniqueError` for one.
- **The Go SDK refuses a transition it cannot run as the model says.** A guard that was source text,
  because the model was not compiled, held for every record. A statement other than `set` and
  `emit` was skipped, and a `set` with an expression stored the expression itself. The first is now
  `GUARD_UNSUPPORTED` and the others `STATEMENT_UNSUPPORTED`, both `501` with nothing stored. What
  the engine does cover is evaluated in `set` and in the `data` of an event: `now()`, `today()`, a
  field of the record, and the functions listed in `sdk/go/README.md` (ADR-0008).
- **Vite is upgraded for GHSA-p4f5-76q4-ffq7 (CVE-2026-140097).** A request to a Vite development
  server that is exposed to the network could run code on the machine behind it. The workspace,
  the docs site and the canvas spike now resolve Vite 8.3.7, and the kitchen sink 6.4.6. No
  published package depends on Vite: it builds Studio, the `/app` host, the docs site and the
  kitchen sink, and runs the tests. The `dev` scripts of the docs site and the kitchen sink do
  start its development server, which listens on the local machine unless it is given a host. Run
  `npm ci` in the root of an existing checkout and in each of those folders to get the fix.
- **The docs site resolves `parse5` 8.1.1**, which fixes GHSA-wp8c-jm64-5g84, a denial of service
  that `npm audit` reports at high severity in the toolchain that builds the site.

### Added
- **The Rust SDK is an engine.** It runs a compiled model inside a Rust program, without a server or
  JavaScript: validation, computed fields, decision tables, permissions, transitions and actions. It
  passes all 274 shared cases that are about an engine. `Sidecar` drives the whole runtime as a child
  process. The former HTTP client called an address that no server has; it is gone, and so are
  `SidecarClient` and the hand-written model types.
- **The `operations` conformance suite**, 35 cases for what a transition or an action does to a record,
  and `conformance/compiled/models.json`, the compiled model of every case, so that an engine in another
  language runs the suites without a compiler. `conformance/README.md` says which engine runs which.
- **Studio exports and imports a project as one file.** The toolbar has a button for each. Export
  downloads the open sources, unsaved changes included. Import applies a bundle as one unsaved
  change: Undo takes it back, only Save writes it, and files that are not in the bundle stay as they
  are. A file that cannot be imported is refused with the reason.

### Changed
- **A date in an expression is read strictly** (`spec/semantics/temporal.md`). `addDays`, `diffDays`,
  `addDuration`, timers and schedules took any text that JavaScript takes: `"10"` was a month,
  `2026-02-30` became March 2, and a time without an offset depended on the timezone of the server. Such a
  text now fails with `INVALID_DATE`, and a time without an offset is UTC.
- **The app host and Studio run on `uidl-runtime` 0.3.0.** Kerangka bundles the runtime, so a project
  gets it with this release. A document that reads `$data.<source>.error` now sees the code and the
  message of a failure of the server, such as `forbidden` or `not_found`; every one of them was
  `server`. `@kerangka/uidl-projector` asks for `^0.3.0`.
- **`DataErrorCode` of `@kerangka/uidl` has two more values**, `unauthorized` and `rate_limited`, as in
  the runtime. A `switch` or a `Record` in your code that lists every code must add them.
- **A list costs what it returns.** SQLite and PostgreSQL answer a page and its total themselves when
  they can evaluate the whole condition, read filters included. Over HTTP on 50,000 SQLite records, a
  page with a condition a third of them meet went from 6 to 416 requests per second, a page behind a
  read filter from 70 to 378, and a single read or a create runs 1.8 times as often. A store says
  whether its answer is exact, and every record is still checked before it is returned (ADR-0058).
- **Every update counts `version`**, also one that does not check it. The store certification kit
  asks for that, and for transactions that keep concurrent work apart. `storeTestKitModel` is the
  model of the kit's records, for a store that needs its tables created.
- **A field an entity does not have is refused.** A create or an update that names one answers
  `422` with `UNKNOWN_FIELD`, and so does a filter or a sort with `400`. It used to be stored, or
  to fail in the database.
- **A tenant-scoped entity needs a tenant to be written.** Without one the Node server answers
  `403 TENANT_REQUIRED`, as a read did.
- **Rounding is `HALF_EVEN`, as the specification says.** `round(0.525, 2)` is `0.52`; it was
  `0.53`. This changes the last digit of a value that is exactly halfway, in the reference engine
  and in the Go, Python and Dart SDKs (ADR-0057).
- **SQLite refuses a decimal it cannot keep.** A declared decimal of more than 15 digits answers
  `422 DECIMAL_PRECISION` in place of being stored rounded. PostgreSQL and the in-memory store keep
  up to 28 digits.
- **A request body is limited to 1 MiB.** A larger one answers `413 PAYLOAD_TOO_LARGE`. Set
  `maxBodyBytes` on `KerangkaServer` or `createKerangkaHonoApp` to change it.
- **A key or a `unique` field cannot be taken twice, on every store, and the answer is
  `409 NOT_UNIQUE`.** A second record with the key of one that exists, or a value another record
  already holds in a `unique` field, now answers `409` with the code `NOT_UNIQUE` and the field
  named in `errors`, on a create and on an update, whichever store is behind the server. A new
  `UniqueConstraintError` in `@kerangka/ports` is what a store throws; `kerangka dev`,
  `kerangka serve`, the Node server and the Hono adapter turn it into the answer, and the OpenAPI
  document declares `409` on a create. The PostgreSQL adapter maps `23505`, SQLite maps its
  primary key and `UNIQUE` errors, and SQLite also asks before it writes, because a table built
  from the first record has no `UNIQUE` column to refuse a repeat. The in-memory store takes
  `uniques` and `keys` options for this, and `declaredStoreRules(kir)` in `@kerangka/compiler`
  derives them with the references, so `new MemoryStore(undefined, declaredStoreRules(kir))` holds
  a model to what a database would. Missing or null values may repeat; a blank form value is
  stored as null when the field type defines blank as absent. A soft deleted record keeps its
  values, as its row does.
- **The in-memory store keeps a record under its declared key.** A model whose key is not `id`,
  such as the first `unique` field, which the compiler makes the key, stored its records under a
  counter, so a `ref` to the entity could not point at the key as it does on SQLite and
  PostgreSQL. A record is now stored, looked up and referenced by the value it has in its key, and
  `id` is that value. A model whose key is `id` is unchanged.
- **The Go server keeps a record under its declared key, and once.** A model whose key is not `id`
  stored its records under a counter: `GET /api/Product/A1` answered `404` for the product whose
  `sku` is `A1`, and a second product with that `sku` was stored beside it. The declared key is now
  the address of the record and `id` is that value, a second one answers `409 NOT_UNIQUE`, and a key
  that is neither text nor a number answers `422 TYPE_MISMATCH`. `server.New` hands the keys to its
  `MemoryStore`, and moves the records it already holds; it panics when two of them share a key. A
  host that wraps the store makes it with the new `server.NewMemoryStoreFor(doc)`. A custom
  `ports.StorePort` is unchanged, and is given the value of the declared key as `id`.
- **The Go SDK evaluates the defaults it can, and generates a key of its type.** A default of `now()`
  or `today()` was stored as that text, and is now the time. Another expression, such as
  `addDays(today(), 30)`, answers `501 UNSUPPORTED` with `DEFAULT_UNSUPPORTED` when a write leaves the
  field out. A generated key is a number for an `int` and a random UUID for a `uuid`; it was `rec-1`
  for both. A computed field that is a decision with one output holds the value, not an object.
- **Text functions of the Go evaluator read text as the specification does.** `len` counts code
  points and not bytes, a number becomes `1000000` and not `1e+06`, and `true > false` holds. A
  comparison of two lists, or the order of a list and a value, is unsupported, where the first could
  panic and the second was false. This applies to guards as well.
- **Studio opens with a third of the JavaScript.** The console loaded the UIDL renderer and Zod
  before it could show anything, though only the preview uses them. It now opens with 249 KiB
  instead of 769 KiB, fetches each canvas when its tab is first opened (the Map, which opens
  first, is another 186 KiB), and fetches the preview's document check when the preview is opened.
  A canvas that cannot be fetched can be tried again without losing the draft. The build fails
  when one of these steps outgrows its budget.
- **Studio says how far a model is over its inspection limit.** A model with more than 50 entities
  or 500 fields was refused with "The model exceeds the P1 inspection budget." The diagnostic now
  gives the model's counts and both limits. The limits are unchanged.
- **Problems of the Go server carry a `code` and `errors`**, as those of the TypeScript servers do,
  and `type` ends in that code. A validation problem is now `application/problem+json`, and keeps
  `invalid-params`. A delete that removes nothing answers `404`.

### Fixed
- **A project of `kerangka scaffold` installs and starts.** The React frontend asked for
  `@hi-donwi/uidl-runtime`, which npm does not have, and the Node backend for `workspace:*` packages, which
  npm refuses, so neither part of the default project could be installed. The Flutter frontend used a widget
  that `uidl_flutter` does not have, and a hyphen in the name of the project made its package name invalid.
  The React frontend is now a Vite app that opens on a list, the Node backend listens on port 8080 as the
  others do, and the README of the project says how to start each part. `kerangka switch frontend` opens on a
  list of your own model, where it named `task-list`. The polyglot example has the same corrections.
- **The items of a list are checked as fields are.** `list<decimal>`, `list<date>` and a list of enum
  values accepted any item of the right JSON kind, and the bounds of an item were ignored.
- **The types of `codegen` compile and read real records in every language.** CI now builds them and has
  them read a record and write it back. Before, the Java and Dart types did not compile, the Python types
  did not know `dueDate` and failed on a `false` default, and the Go types read no `date` and did not
  compile for a model without a date or a decimal. In all of them:
  - A reference to a stored entity is its key, and one to an embedded entity is that entity.
  - Names and enum values such as `tenant_id`, `class`, `1st` and `on-hold` keep their spelling in JSON.
  - Dart refuses an enum value that the model does not have. It took the first one.
  - Java types are nested in one class with the name of the file, `Models` by default, and an integer is a
    `Long`. In Go a `date` is a `Date`, and an optional reference is a pointer.
  - The WebAssembly types lose `validate`, which was always true, and operations that did nothing.
  - The output has no time of generation, so the same model gives the same file.
- **A scaffolded Go backend compiles.** It had two packages in one folder.
- **The specification names the error codes that engines use**, such as `PERMISSION_DENIED` and
  `INVALID_STATE_TRANSITION`, and lists those of expressions.
- **The data adapter tells a missing sign-in and a rate limit from a wrong input.** `@kerangka/uidl` gave
  a `401`, a `412` and a `429` the code `validation`. They are now `unauthorized`, `conflict` and
  `rate_limited`. A server of Kerangka sends none of the three itself: they come from what you put in
  front of it, such as a sign-in check, a proxy or a rate limiter. A code of Kerangka in the body still
  decides over the status.
- **`record.<field>` inside `sum` and `avg` reaches the outer record.** `sum(lines, qty * record.rate)`
  passed `kerangka check` and then came to `0`, since `record` was the row. A bare name is now a name of
  the row alone: one that the row lacks is null, and never the field of that name on the record. A field
  of the record with the name of a row field no longer fails the sum.
- **`len()` counts characters** (`spec/semantics/strings.md`), not UTF-16 units, so a character outside
  the basic plane counts once.
- **A model can call `startsWith()`.** The specification and the engine have it; the compiler refused it.
- **An operation cell takes one argument without a list**, as `spec/semantics/cells.md` says:
  `{ "operator": "neg", "path": "amount" }` failed with an internal error.
- **A timer that names no moment refuses the operation** with `TIMER_INVALID`. An invalid duration in a
  statement, and an empty field in `"timer": { "at": "sendAt" }`, ended in an internal error; an empty
  field now asks for no timer.
- `coalesce()` no longer evaluates what comes after the value it returns, and arguments of `concat()`
  and of a decision table are evaluated once.
- **Concurrent requests no longer lose each other's writes.** Of a hundred actions on one record at
  the same time a few were counted, and a transition that may happen once happened for everyone who
  asked in time, each with its own event and effects. An action, a transition, an update and their MCP
  tools now write over the version they read, and are evaluated again when it has changed. After
  eight attempts the answer is `409` (ADR-0058).
- **A transaction has its connection to itself.** On SQLite, or one PostgreSQL client, a write of one
  request joined the open transaction of another and was undone with it. On a PostgreSQL pool the
  statements of one transaction went to several connections, so it was neither whole nor undone. A
  transaction inside another is a savepoint, on every store.
- **Timers held in a database go off.** The runner asks for due jobs without a time, which SQLite
  answered with an error that nobody saw and PostgreSQL with no jobs, so a scheduled transition never
  ran on either, and on SQLite a `cancel` effect failed. The runner also no longer starts a job a
  second time while it still runs, and says when it cannot read the due jobs.
- **An event that a transition names in `emit` is raised.** The compiler accepted the list and the
  TypeScript engine raised it for an action, and dropped it for a transition.
- **An action on the Node server is run with its input alone.** The route first tried the action as a
  transition, without the input. An action whose input is optional was carried out as if none had been
  sent.
- **An action called through MCP delivers its events and effects**, as the REST route does.
- **Generated schemas are accepted by the database.** PostgreSQL refused a reference to a table that
  comes later or refers back, a reference in a model with tenants, a reference to an `int` or `uuid`
  key, and a tenant field the model declares itself. SQLite refused the writes to two of them. A
  reference now has the type of the key it holds and stays inside its tenant. A migration creates the
  tables it adds the same way, and adds a `float` as a number.
- **Pages of records that sort the same have no gap and no repeat.** The key is the last part of every
  order. On PostgreSQL a list of 20,000 records with one status showed 19,976 of them.
- **Text that looks like JSON stays text on SQLite.** A `string` or `text` field that held `[1, 2]`
  was read back as a list.
- **An embedded record is read back as an object on PostgreSQL**, and not as its JSON text.
- **A value the database cannot hold is no server error.** Asking PostgreSQL for a `uuid` key that is
  none answers `404`, and a reference to one is a missing target.
- **An invariant that cannot be evaluated stops a transition or an action.** One that divides by
  zero, for example, refused a create and an update, but a transition or an action that led to it was
  carried out and stored. It now answers `422` with `INVARIANT_EVALUATION_ERROR` and the message of
  the invariant, and nothing is stored (ADR-0008).
- **Studio asks before a reload discards unsaved changes.** A draft exists only in the open page,
  and reloading or closing it dropped the changes without a word. The browser now asks first
  while there are unsaved changes.
- **Reload in Studio asks before it discards the draft.** When the file changed on disk during an
  edit, the Reload button beside the message dropped the unsaved changes at once. It now says how
  many it would discard and lets the author keep them. Without a draft it reloads as before.
- **Studio names the right flag on a read-only session.** The Save button said to start Studio
  with `--writable`, which the CLI refuses. It now says `--studio-writable`.
- **Studio imports every bundle it exports.** `POST /api/import` took at most 64 KiB and closed
  the connection on anything larger, while an export may be up to 4 MiB. The import now takes the
  same 4 MiB, and a larger bundle is answered with `422 STUDIO_IMPORT_LIMIT`.
- **Studio imports a bundle whose model file has a long name.** The import refused a name of more
  than 128 characters, while a project opens and exports one of up to 240. It now holds the name to
  the same rule as every other source path, so a name no project can have is refused as well.
- **Studio imports a bundle that holds an empty file.** An empty page file was exported and then
  refused by the import.
- **Studio says when a reload fails.** A reload that could not read the project showed nothing, and
  after a save conflict it reported the draft as discarded while the draft was still open. The
  message now gives the reason, says that the draft is still there, and offers Reload again.
- **Studio answers a draft that is too large.** A change that took the project over 4 MiB closed the
  connection, and the console said that Studio was not answering. The answer now names the limit.
- **Studio names the limit a project is over.** Every size limit was answered with the same general
  text. The message now states the limit, and the model's own count or the file where there is one,
  and says what to do or what still works.
- **Studio shows the column of a source it cannot parse.** The problem list gave the line only.
- **A guard that was not compiled refuses the operation.** The TypeScript engine skipped the `when`
  of a transition or an action when it was source text, as in a model that did not go through
  `kerangka compile`, so the operation ran for every record. `can`, `plan` and `run` now answer
  `GUARD_UNSUPPORTED`, `available` leaves the operation out, and the Node server and the Hono
  adapter answer `501` with nothing stored. Compile the model to run it (ADR-0008).
- **A transition or an action stores only values its fields can hold.** One that set a number
  outside `min` and `max`, text in an `int` field or a malformed `email` was carried out and stored,
  where a create and an update refused the same value. It is now refused with the code of the field
  error, such as `MAX_CONSTRAINT`, `TYPE_MISMATCH` or `REQUIRED_FIELD`, and the servers answer `422`.
  The check covers the fields the operation changes, computed ones included. A stored record that
  breaks its model in another field still moves through its workflow
  (`spec/semantics/cells.md`, section 6).
- **Decimals are exact.** `123456789012345.67 * 3` is `370370367037037.01`, and
  `9007199254740993.01` keeps its last digits through a read, a guard, a computed field, a filter
  and a sort. The engine computed with binary floating point, which the specification forbids. A
  value that a number holds is still a number in a record; a longer one is its wire string. A
  decimal of more than 28 digits is `INVALID_DECIMAL`. The Go, Python and Dart SDKs follow
  (ADR-0057).
- **SQLite works with a model that declares `multitenancy`.** A record came back with
  its tenant under the name of the column, so it was refused to the tenant that owns it. A model
  that calls the field anything but `tenantId` failed the same way on every store.
- **A delete that removed nothing answers `404`.** The SQLite and PostgreSQL stores reported
  success for a record of another tenant, or one already gone. Nothing was deleted then either.
- **The Node server reads a body in any language whole.** A character of several bytes that fell on
  the edge of two chunks was corrupted.
- **`limit`, `offset` and the sort direction are checked.** `limit=abc` reached the store as `NaN`.
- **Creating a record no longer replaces another.** On the in-memory store a second create with
  an `id` that existed replaced the record and answered `201`, and an id the store generated came
  from the number of records, so after a delete it repeated the id of a record that was still
  there and overwrote it. Generated ids now count up and are never handed out twice. The Node
  server named a record created without a key from the clock, so two creates in the same
  millisecond could get the same one; it now uses a random identifier. On SQLite a repeated key
  was an `INTERNAL_ERROR`, and a `unique` field was not enforced at all when the table had been
  built from data.
- **The Hono adapter answers a refused reference and a malformed body as the caller's mistake.**
  `createKerangkaHonoApp` keeps the references of the model on its default in-memory store since
  0.1.11, but only the Node server turned the refusal into an answer, so here a create or update
  that pointed at a record that does not exist and a delete of a record that others still point to
  both answered `500 INTERNAL_ERROR`. They now answer `422 REFERENCE_NOT_FOUND` and
  `409 REFERENCE_IN_USE`, as `kerangka dev` and `kerangka serve` do, and so does an adapter given
  a SQLite or PostgreSQL store. A request body that was not JSON used to read as `{}`: a create
  answered `422` for the fields it seemed to lack, and an action ran as if it had been sent no
  input. It now answers `400` with the code `INVALID_JSON`, or `INVALID_BODY` when the JSON is not
  an object. An empty body is still an empty object.
- **`>` and `<` work in field shorthand, as PLAN section 5.4 documents.** `"int! > 0"` and
  `"decimal(5,2)! > 0 <= 50"` failed compilation with "Unknown type 'int > 0'". The model has
  inclusive bounds only, so an exclusive bound is read as the inclusive one next to it on the
  steps the value can take: `> 0` is `min: 1` on an `int` and `min: 0.01` on a `decimal(5,2)`, and
  `< 10` is `max: 9` on an `int`. The same holds for the size of a `string`, `text` or `list`. A
  `float`, and a `decimal` with no scale, have no next value: they now fail with
  `INVALID_BOUND`, "Cannot read the bound in 'float > 0'", and a hint to use `>=` or a rule, in
  place of the misleading unknown type. A misspelled type before a bound is still reported as
  the unknown type it is.
- **`spec/semantics/errors.md` lists the field error codes the engine emits.** The table named
  `REQUIRED` and `OUT_OF_RANGE`, which no engine emitted, while the engine answers
  `REQUIRED_FIELD`, `MIN_CONSTRAINT` and `MAX_CONSTRAINT`, with `TYPE_MISMATCH`,
  `INVALID_DECIMAL`, `INVALID_ENUM_VALUE` and `INVALID_FORMAT`, and clients already match on those.
  The table now describes them, including what `min` and `max` measure on a number, a string and
  a list. `PATTERN_MISMATCH` and `LIMIT_EXCEEDED` are marked reserved, since no engine emits them.
  No code changed.
- **An update works on PostgreSQL.** The server sends the whole record back after merging a
  change into the stored one, so the statement assigned `updated_at` twice, which PostgreSQL
  refuses: every `PUT` and every action that wrote a record answered `500`.
- **A `date` stays the date that was stored.** The `pg` driver reads a `date` as midnight in
  local time, which is the day before once written as UTC, so east of Greenwich each save moved
  the field back a day. The PostgreSQL store now hands out a `date` as `YYYY-MM-DD` and
  timestamps as ISO 8601 text, as the other stores do.
- **`float` and `json` fields are a number and a document on PostgreSQL.** Both were `TEXT`
  columns, so a `float` came back as text and sorted as text (`10` before `9`), and a `json` field
  came back as the JSON text of what was sent. The DDL now makes them `DOUBLE PRECISION` and
  `JSONB` (`REAL` and `TEXT` on SQLite). `initSchema` does not change a table that already exists,
  and `kerangka db diff` compares two models, so it does not show this either. The stores read,
  filter and sort such a column as a number and as a document all the same, but without its index.
  To change it on PostgreSQL:
  `ALTER TABLE task ALTER COLUMN ratio TYPE DOUBLE PRECISION USING NULLIF(ratio, '')::double precision;`
  and `ALTER TABLE task ALTER COLUMN meta TYPE JSONB USING meta::jsonb;`. The second is refused while
  a record holds a plain text, which 0.1.11 stored without quotes; saving that record adds them.
  SQLite cannot change the type of a column. An executor of your own in front of PostgreSQL has to
  pass on the `fields` of the answer of `pg`. If it returns `rows` alone, change both columns before
  you upgrade: a `float` would be compared as text, and a document would be stored as a text, with one
  more layer of quotes at every save.
- **Generated schemas include the runtime columns every store uses.** Each table now has
  `version` for optimistic concurrency and `deleted`/`deleted_at` for soft deletion.
  PostgreSQL DDL adds them idempotently to existing tables; SQLite `initSchema` adds any
  missing columns to an existing local database. Existing records start at version 1 and are
  not marked deleted.
- **A field left blank in a form is stored as no value.** Only a date was. An optional `decimal`
  left empty was refused with `INVALID_DECIMAL`, an optional `enum` with `INVALID_ENUM_VALUE`,
  and an `int`, `float`, `bool`, `email`, `url`, `uuid`, `time` or `ref` kept an empty string,
  which a typed PostgreSQL column refuses. The empty string is now read as `null` for all of
  these; `string`, `text` and `json` fields keep it. A rule that compared one of these fields with
  `""` has to compare it with `null`. Records already stored with `""` are not rewritten.
- **A new form no longer starts an amount at `0`.** A required `decimal` that nobody typed into
  was saved as zero. It now starts empty and is reported as required.
- **A list in `/app` shows a whole number as one**, `5` where it showed `5.00`.
- **An optional unique field is no longer taken as the entity's key.** An entity with no `id` and
  no `key` used its first `unique` field as the key, required or not. With
  `"mail": "email unique"`, a record saved without an address was given a generated id in `mail`,
  and the SQL schema made the column the primary key. Only a required unique field
  (`"string! unique"`) stands in for `id` now; otherwise the key is `id`. For a model this
  affects, the generated schema changes: add the `id` column to an existing table and move the
  primary key to it, or declare `"key": "<field>"` and make the field required to keep it.

## [0.1.11] - 2026-12-07

### Changed
- **`kerangka dev` and `kerangka serve` keep references between records, as the database stores
  do.** A `ref(Entity)` field was an unchecked string on the in-memory store, so a record could
  point at nothing, at an object, or at a record that was later deleted, and a model that worked
  in development answered `422` or `409` on SQLite or PostgreSQL. The in-memory store the server,
  the Hono adapter and the CLI create for themselves now refuses a create or an update that
  points at a record that does not exist (`422 REFERENCE_NOT_FOUND`) and a delete of a record
  that others still point to (`409 REFERENCE_IN_USE`), as the foreign keys of the generated
  schema do. A blank reference is still no reference, a soft delete is not blocked, and an
  update does not re-check a reference it leaves alone. `new MemoryStore()` on its own checks
  nothing, so a test that seeds records in any order is not affected; pass
  `{ references: declaredReferences(kir) }` as its second argument to enforce a model's
  references. `@kerangka/compiler` exports `declaredReferences`.
- **A field must hold a value of its declared type, and its bounds are applied (ADR-0054).**
  Validation checked required fields, numeric bounds, decimals, dates and enums, and let every
  other value through. A `string >= 2 <= 5` took a text of any length, `int` took `2.5` and
  `"many"`, `bool` took `"yes"`, a `url` took `javascript:alert(1)`, and a reference took an
  object. A write with such a value now answers `422 INPUT_INVALID` with a field-level error:
  `TYPE_MISMATCH` for a value of the wrong type, `INVALID_FORMAT` for an `email`, `url` or `uuid`
  that is not one, and `MIN_CONSTRAINT` or `MAX_CONSTRAINT` for a bound. `min` and `max` bound a
  text by its length in Unicode code points and a list by its number of items. A blank optional
  field is still no value and is not checked, and a whole number written as text, as a form
  sends it, is stored as the number. Records already stored are not rechecked until they are
  written again. Only the TypeScript engine checks this so far; the other SDK engines are not
  changed by this release.
- **JSON Schema and OpenAPI publish those bounds.** A text's `min` and `max` become `minLength`
  and `maxLength`, a list's become `minItems` and `maxItems`, and a `url` is `format: uri` with
  `pattern: ^https?://`. A decimal and a date keep `x-kerangka-min` and `x-kerangka-max`.

### Fixed
- **A request body that is not a JSON object is answered `400`, not `500`.** Invalid JSON reached
  the catch around every request as a plain error and answered `500 INTERNAL_ERROR` ("Invalid
  JSON body"), and a JSON string, number, array or `null` as the body answered `500` with a raw
  JavaScript message. Both are now `400 Bad Request` as `application/problem+json`, with the code
  `INVALID_JSON` or `INVALID_BODY`. An empty body is still an empty object, so a create with no
  body still answers `422` with the missing fields. An action whose body was not valid JSON used
  to run as if it had been sent no input at all; it now answers `400` and does not run.
- **The OpenAPI document declares the answers the server gives.** A create declared `400`, `401`
  and `403` and an update `400` and `404`, while the server answers `422` for input that fails the
  model's rules and `409` for a version conflict or a record still in use. A create now declares
  `422`, an update `403`, `409` and `422`, a delete `403` and `409`, and every action `404` and
  `422`. The additions only describe answers that were already given.
- **A list written in shorthand keeps its bounds.** `list<string> >= 1 <= 3` dropped `>= 1 <= 3`
  while compiling, so the model never bounded the list.
- **A default of `= []` or `= {}` is an empty list or object, not the text "[]".** The SQL
  `DEFAULT` and the Python generator now write it as JSON, and JSON Schema publishes an array
  default as `default`.

## [0.1.10] - 2026-12-06

### Fixed
- **`/app` names a home page "Home", not `home`.** The navigation and the welcome page's list of
  your screens named a list by its entity ("Greeting") but any other screen by its raw id, so a
  view named `home` showed as `home` next to capitalised neighbours. A screen that is not a list
  now takes its id written as a label: `home` is "Home" and `my-tasks` is "My tasks". Lists and
  every route are unchanged.
- **`kerangka dev` says how to pass `--studio` through npm.** `npm run dev --studio` starts no
  Studio: npm reads a flag written without `--` itself and never passes it to the script, so the
  server only printed that Studio was not running. Started by `npm run`, that line now names the
  command that works (`npm run dev -- --studio`) and says so when npm took the flag. A direct run,
  `npx`, pnpm and Yarn print the same line as before.
- **A reference the database refuses is answered as the caller's error, not as a 500.** On the
  SQLite and PostgreSQL stores a create or an update that points at a record that does not exist,
  and a delete of a record that others still point to, were refused by the database's foreign key
  and reached the client as `500 INTERNAL_ERROR` with the driver's "FOREIGN KEY constraint
  failed". They now answer `422 REFERENCE_NOT_FOUND` and `409 REFERENCE_IN_USE`, with a message
  that names the record, and the write is refused as before. `@kerangka/ports` exports
  `ReferenceConstraintError` for a store to throw. The in-memory store enforces no references and
  answers as it did.

## [0.1.9] - 2026-12-06

### Changed
- **`/app` opens on a welcome page when the model has no home of its own.** It used to open on
  the first list, which for a new project is an empty table. It now says "Hello, World" and links
  your screens, the developer index, the OpenAPI description and the documentation, as the first
  page of a new project does in other frameworks. A model that declares a view named `home`
  (route `/`) or `navigation` (a landing page per role) is unchanged, and so is every other path:
  the welcome page answers only the root. The brand link in the header returns to it.

## [0.1.8] - 2026-12-06

### Changed
- **The app host and Studio run on `uidl-runtime` 0.2.1.** Kerangka bundles the runtime, so a
  project gets its fixes with this release. Two of them reach `/app`: a border that names no
  colour is drawn in the theme's border colour, not in the text colour, and a form no longer
  gives the checkbox of a yes-or-no field a `size` prop it does not take. The screens of the
  invoicing example look the same as on 0.2.0. `@kerangka/uidl-projector` asks for `^0.2.1`.

## [0.1.7] - 2026-12-06

### Added
- **`/app` forms have a date and a datetime picker.** A `date` field uses the browser's date input,
  and a `datetime` or `instant` field its date-and-time input, in a form and in the rows of an
  embedded list. `uidl-runtime` has no date widget, but its text field passes `type` through to the
  input, so a date needs no new component. A datetime is stored as a UTC instant and picked on the
  browser's own clock, so the host converts both ways (`DateTimeInput`) and shows the stored instant
  under the box. The projector wraps the datetime's text box in a `custom` node named `DateTimeInput`
  and keeps the box as its child: a host that does not provide the component, such as Studio's
  preview or one that embeds the projector, still shows the text box and takes the instant typed as
  before. A `datetime` cell in an embedded row was offered as a date; it is now a datetime.

### Changed
- **The engine refuses a date or a datetime that is not in its wire form.** The temporal spec
  (`spec/semantics/temporal.md`, section 2) fixes a `date` as `YYYY-MM-DD` and a `datetime` or
  `instant` as a UTC instant ending in `Z`, and says anything else fails with `TYPE_MISMATCH`. The
  engine stored whatever text a field was given, so `"next friday"` was saved as a due date. A
  create or update now answers 422 and names the field (`dueOn`, or `lines.1.on` inside a row of an
  embedded list). A blank, `null` or absent value is still no value, and a `Date` object, which a
  SQL adapter returns for a stored column, passes. **Check your data:** a `date` field that holds a
  timestamp such as `2026-12-06T00:00:00Z` is now refused on write; keep the timestamp in a
  `datetime` field or cut it to the day. A stored record is not rewritten, but a patch to it is
  validated whole, so an old value that does not fit must be corrected with the patch. A date
  a form left blank (`""`) is stored as `null`, not as an empty string, which a SQL date or
  timestamp column refuses.

### Fixed
- **Studio inspection works under Yarn Plug'n'Play.** Studio inspects a model in a child `node`
  process whose working directory and worker script sit inside the `kerangka` package. Plug'n'Play
  keeps a package in a zip, so the process could not start (`spawn ENOTDIR`) and `/api/project`
  answered `STUDIO_PROJECT_UNAVAILABLE`. The package now sets `preferUnplugged`, so Yarn unpacks it
  on install; no setting in your project is needed. npm and pnpm ignore the field. The note under
  0.1.2 that Studio inspection does not work under Plug'n'Play no longer applies from this release.
- **A datetime field in a form asks for a datetime.** The form recipe's date input is a text box
  whose hint reads `YYYY-MM-DD`, so a field such as `paidAt: datetime` was offered as a day while
  it holds a value like `2026-12-06T04:50:10.000Z`. Its hint now reads `YYYY-MM-DDTHH:MM:SSZ`.
  A `date` field is unchanged. (A host that provides `DateTimeInput`, as `/app` does, shows a picker
  instead; the hint is what a host without it shows.)

## [0.1.6] - 2026-12-06

### Added
- **`/app` edits the rows of an embedded list, such as invoice lines.** A form whose model has a
  stored `list(Line)` of an `embedded` entity now shows an editor for it: one table row per line,
  a cell per field the line declares (text, number, decimal, date, yes/no, enum), `Add` and
  `Remove`, and the server's message under the cell it names. It sits where the view's
  `sections` put it, and Save sends the rows with the record. The projector emits a `custom`
  node named `EmbeddedRows` (props `field`, `label`, `addLabel`, `columns`, and `value` and
  `errors` bound to the state); the page `kerangka dev` serves supplies the component. A host of
  your own that does not supply it shows an empty labelled slot, and the form saves as it did.
- **`withReferenceLabels` in `@kerangka/uidl`, and `references` on a list in `GET /screens`.** A
  record holds only the id of what it references, so a table could show nothing else. Each list
  now names the references its columns show (`{ field, entity, fields }`), and the wrapper gives
  every row the target's fields as `<field>.<name>` keys (`customer.name`), reading each distinct
  target once through the adapter, so the server still decides what the caller may see.

### Changed
- **The application at `/app` runs on `uidl-runtime` 0.2.0.** `@kerangka/uidl-projector` requires
  `^0.2.0`, and Studio and the app host pin it. The app host no longer patches the runtime's
  stylesheet: 0.2.0 lays the sidebar of the shell out beside the screen, stacks it on a narrow
  screen, and defines the inset its form rows use.

### Fixed
- **The engine checks the rows of an embedded list.** `validate` read the constraints of the
  record's own fields and never those of an embedded entity, so a line with no description, a
  quantity of 0 or a negative price was saved. Every row is now checked against its entity's
  required, `min`, `max`, enum and decimal rules, and an error names its cell by path
  (`lines.1.qty`). A value type or embedded entity held in a single field is checked the same
  way. A reference to a stored entity is still checked where that entity is saved.
- **An edit form shows a record's decimals as the API prints them.** `5.00`, not `5`, also inside
  an embedded row. The form's state came from the stored value instead of the wire form.
- **A list shows the name of a referenced record.** A declared column such as `customer.name`
  was dropped; it now shows, labelled "Customer Name". A plain reference column shows the
  target's `name`, `title`, `displayName`, `fullName` or `label`, else its first unique text
  field, and still shows the id when the target has none of those. The list sorts by its first
  stored column, never by a reference. `/app` uses the wrapper; a host of your own does so by
  wrapping its adapter.
- **A create form shows the value an expression default will record.** `issuedOn: date = today()`
  was shown empty, and a required field with such a default (`createdBy`) could not be saved
  empty. `GET /screens/{createForm}` now evaluates the model's defaults for the caller with the
  engine, and the form is filled with them: today's date, the acting user. Literal defaults are
  unchanged, and an edit form still shows the record.
- **A form does not ask for what the server keeps.** The fields of `std:auditable`,
  `std:softDelete` and `std:tenantScoped` (`createdAt`, `updatedBy`, `deletedAt`, `tenantId` and
  the like) are marked `system` and no longer appear in a scaffolded form or among a scaffolded
  list's default columns. A form view whose `sections` name one still shows it, read-only. The
  server stamps them on write, and an edit keeps the ones the form leaves out.
- **An edit form is titled by the record's name.** `Customer: Globex` instead of
  `Customer (cust_1796...)`, in the page title and the header. The name is the record's naming
  field (`name`, `title`, ...), else its first required text field, cut at 60 characters; a
  record with neither keeps the id.

## [0.1.5] - 2026-12-06

### Added
- **`kerangka dev` serves the running application at `/app`.** The model's screens, rendered by
  `uidl-runtime`: lists, create and edit forms, dashboards, navigation and actions, with the
  server applying the model's permissions and rules. The playground at `/` links to it. A server
  embedded in your own host serves it only with `appPage: true`; `kerangka serve` does not serve
  it. Embedded lists (such as invoice lines) are not editable yet, and a table column that holds
  a reference shows the record id.

### Changed
- **The dev playground looks like Kerangka Studio.** It uses Studio's warm light palette, method
  colours, system fonts and mark (also as the page icon). It no longer follows the browser's dark
  mode, because Studio is light only.
- **A reference field in a form names its records.** `/screens` now offers the target's `name`,
  `title`, `displayName`, `fullName` or `label`, else its first unique text field, instead of the
  record id. A target with none of those still lists ids.
- **Untitled form sections have no heading.** A form with `sections` and no `sectionTitles`
  printed `section-1`, `section-2`; its fields now follow each other in the declared order.

## [0.1.4] - 2026-12-06

### Security
- **The bundled `hono` is now 4.13.23.** `kerangka` ships `hono` inside its tarball, so an app
  cannot upgrade it on its own. 0.1.3 bundled 4.13.13, which `npm audit` reports at moderate
  severity: GHSA-4m76-xfj5-7975, GHSA-h7mg-cq63-vhpq, GHSA-46wx-v44x-9hh2, GHSA-4h7h-rv7c-7m2v and
  GHSA-3gg2-335m-rxc6. Upgrade to 0.1.4 to clear them.

## [0.1.3] - 2026-12-05

### Added
- **`kerangka dev --studio` starts Studio next to the dev server.** One command serves the REST
  playground and Studio, and Ctrl+C stops both. Studio keeps its own loopback port (`--studio-port`,
  default 8080, `0` picks a free one), `--studio-prefix` and `--studio-writable` apply to it, and
  its launch link, which carries the per-launch access token, is printed in the terminal only. The
  playground page then shows Studio as running and where it listens, without the token. If Studio
  cannot start (its port is taken, build assets are missing) neither server starts, and a Studio
  option given without `--studio` is refused. Without `--studio`, `kerangka dev` prints how to start
  it. New `ServerOptions.studioHost` lets a host that embeds the server say where Studio listens.

## [0.1.2] - 2026-12-05

### Added
- **One public npm package.** `kerangka` bundles the CLI and the workspace SDKs, imported as
  `kerangka/<module>` (for example `kerangka/compiler` and `kerangka/engine-ts`).
  `npm run pack:public` builds the tarball and `npm run test:public-package` installs it offline
  into an empty app, then checks the declarations with TypeScript and a Yarn-style hoisted layout.
  The package installs with npm, pnpm, Yarn 1, and Yarn 4 (`nodeLinker: node-modules`). Under Yarn
  Plug'n'Play the CLI and the SDK work, but Studio inspection does not: it needs the package on disk.
- **Navigation entries can be filtered by role (ADR-0052).** A `navigation` entry is a view id,
  shown to every role as before, or `{ "view": "approvals", "roles": ["manager"] }`. The compiler
  refuses an object entry that names an undeclared view (`NAVIGATION_UNKNOWN_VIEW`) or role
  (`NAVIGATION_UNKNOWN_ROLE`), and `kerangka verify` warns when an entry shows a role a screen its
  permissions would refuse (`NAVIGATION_ROLE_CANNOT_OPEN`). Per-request screens filter the shell
  for the actor's roles, and `GET /screens` names the actor's `landing` route: the first entry it
  sees, or `null`. The filter is presentation; screens stay authorized by entity permissions.
  Static UIDL documents list every entry, because they are built for no actor.
- **Studio Frontend canvas (ADR-0052).** The Frontend tab draws the host's session gate, each
  role and the screen it lands on, the routes its `navigation` entries give it, the list that
  opens each form, and the actions a form offers by state. A route the host will refuse is drawn
  as a refusal with its reason, and a screen no role reaches is marked. Editing route by role
  edits `navigation`: the new `setNavigation` draft operation writes the whole list and keeps
  every other byte of the source. The Map's screen details open the screen on this canvas.
- **Studio Frontend preview.** Preview mode on the Frontend canvas draws each screen with
  synthetic records in the isolated, sandboxed frame, and "Preview as" draws the shell's
  navigation as one role sees it. The inspection carries those per-role documents
  (`ScreenInfo.roleDocuments`, `Inspection.rolePreview`) only when an entry is filtered by
  role, within a fixed budget. Every screen the projector draws for the shipped examples is
  tested against the preview's safe catalog, and the preview isolation browser tests run again.
- **Studio page structure.** The Frontend canvas's screen details edit a list's columns (add,
  remove, reorder) and the form a row opens, and a form's sections: rename a section, move a
  field between sections, into a new one, or off the form, and order fields within a section.
  The new `setListColumns` and `setListOpen` draft operations write one key of the view, and
  `setFormSections` with no sections removes `sections` and `sectionTitles`, so each part can
  return to the projector's default.
- **Studio Automations canvas (ADR-0053).** The Automations tab draws what runs without a
  person: schedules and timed transitions, the operations they start, the events each operation
  emits (including `emit` statements inside `then`, `do`, and `if` blocks), the policies that
  react to them as the engine matches `on`, and the connectors each operation calls. The
  inspection carries it as `Inspection.automations`, read from the entry document with source
  pointers. A run target, a listener, or a connector the model lacks is marked. The canvas is
  read-only and runs nothing.

### Changed
- **The `kerangka dev` playground is redesigned and says how to open Studio.** The page lists every
  entity's REST routes, its actions with their roles and inputs, the spec documents, screens, UIDL
  documents and MCP tools (filterable), shows copyable `curl` commands built from the model's own
  required fields, and follows the system light or dark theme. It is one self-contained page: no
  external fonts, scripts or images. A Studio card names the command to run
  (`npx kerangka studio <model file>`) and explains that Studio is a separate local server in the
  same npm package, so `kerangka dev` does not start it; the launch link carries a per-launch
  access token and stays in the terminal, never on the page. `kerangka dev` also prints the Studio
  command after its URLs. New `ServerOptions.studioCommand` lets a host that embeds the server
  name the command. The old page showed a fixed `v0.2` badge and put model text into the HTML
  unescaped; every model-derived value is now escaped.
- **Generated SQL quotes every identifier.** `generateDDL` and `kerangka db diff` quote table,
  column, constraint, index, and schema names, and escape string defaults, so a name that is a
  reserved word or carries a quote cannot change the statement. SQLite output no longer adds
  `CASCADE` to `DROP TABLE`, and `today()` and `now()` defaults map to each dialect's own
  expression.
- **`kerangka db diff` refuses SQLite migrations SQLite cannot run.** Changing a column's type or
  nullability, or adding a required column without a default or with a dynamic default, needs a
  table rebuild; the command now stops with `UNSUPPORTED_SQL_MIGRATION` and writes nothing,
  where it used to print SQL that fails. `--check-destructive` now stops before any file is
  written or any script is printed.

### Fixed
- **Yarn can install the public package.** 0.1.1 declared the workspace names `@kerangka/*` as
  dependencies, which are not on the registry, so Yarn 1 and Yarn 4 failed with a 404. The
  libraries now ship inside the package under `lib/`, with their imports of one another rewritten
  to relative paths, and `pack:public` refuses to declare or import an unpublished workspace name.
- **Studio inspection finds hoisted modules.** The inspection subprocess stopped at the first
  `node_modules` above an installed package. Yarn leaves an empty one beside the package and hoists
  `yaml`, `hono`, and `uidl-runtime` higher, so the read-only subprocess could not load them and every
  inspection failed with `STUDIO_JOB_FAILED`. It now walks up to the install root.
- **`kerangka --version` reports the installed version.** The CLI read its version from a constant
  that still said 0.1.0 after the 0.1.1 release; it now reads `packages/cli/package.json`.

### Security
- **Hono request context is host-owned (KX-01, ADR-0047).** `resolveContext(request)` provides the
  verified actor and tenant once per data request. Context headers and `?tenantId=` are ignored
  unless `trustContextHeaders: true` is explicitly set; a host denial never falls back to headers.
  Multitenant data routes fail with `TENANT_REQUIRED` before accessing data when scope is missing.
  Anonymous actions and MCP calls cannot promote body-supplied roles to a principal.
- Hono item lookups are tenant-scoped at the store boundary (foreign items now answer 404, not
  403), record mutations cannot change tenant ownership, and idempotency caches are isolated by
  application and verified context. Existing raw-key entries are intentionally not replayed.
  See `packages/adapter-hono/README.md` for migration. The separate Node sidecar and other
  language adapters are unchanged by this Hono slice.

## [0.1.1] - 2026-10-15

### Added
- Form views support validated `sectionTitles` in static and per-request screens. Static forms
  group fields with bounded widths, wide line-table support, and UIDL Runtime presentation hooks.
- Dashboards are served at `GET /screens/{viewId}` through UIDL-Runtime's dashboard recipe, with
  the caller's figures (ADR-0045 amendment). `Engine.kpiSource` and `Engine.kpiValue` compute a
  KPI with K1's own `count`, `sum`, and `avg` over the records its `where` admits; the server
  passes only the records the caller may read, leaves out a KPI over an entity the caller may not
  read, and shows no number for a KPI that cannot be evaluated.

### Changed
- `@kerangka/uidl-projector` requires `uidl-runtime` 0.1.8: the KPI `format` (0.1.7) and an
  install without React (0.1.8), so a server that compiles screens no longer installs React.
  The workspace keeps `react` and `react-dom` as development dependencies, for the tests that
  validate screens with the renderer's `DocumentSchema`.
- Screens compiled per request through UIDL recipes (ADR-0045). `@kerangka/uidl-projector` maps
  list and form views onto `uidl-runtime/recipes` (workflow transitions and input-free actions
  become buttons; `navigation` becomes a shell), and the server serves `GET /screens`,
  `GET /screens/{viewId}`, and `GET /screens/{viewId}/{id}`. A record screen carries the record's
  version and is served only when the actor may read that record.
- Entity templates and official packs (ADR-0043 amendment): `{ "use": "identity:member" }` at an
  entry of `entities` places a pack's entity under the document's own name.
  `@kerangka/identity` (organization, member) and `@kerangka/admin` (an append-only audit entry)
  ship with the compiler and load when named in `packages`. The `saas-auth` starter now uses
  `@kerangka/identity` instead of its own copy of the model.
- Starters are data under `packages/cli/starters/` (ADR-0043): `kerangka init --list` prints the
  catalog, and three new starters join the existing four: `api`, `dashboard`, and
  `admin-console`. Every starter carries declarative examples and passes the examples gate
  (`starters.test.ts`). `kerangka scaffold` builds from the `todo` starter's model.
- `saas-auth` starter: organizations and members with an invite-accept-suspend workflow,
  owner/admin/member permissions, and a role change only the owner may make. Checking
  credentials stays in the host adapter that produces the actor; the screens are UIDL-Runtime's
  `compileAuthPage` and `wrapInShell`.
- Template instances (ADR-0043): `{ "use": "std:approval", "with": { ... } }` at an entity's
  `workflow`, at an entry of its `actions`, or at an entry of `views` is expanded by the
  compiler. Arguments are checked against the template's `params`, keys beside `use` are merged
  as additions only, and the expansion goes through the same structural checks as hand-written
  input. `expandTemplate` in `@kerangka/std` is the one implementation of substitution.
- Polyglot multi-stack code generation targets in `@kerangka/compiler`:
  - Rust code generator emitting idiomatic types with `serde::{Serialize, Deserialize}`.
  - Dart code generator emitting null-safe immutable models with JSON serialization.
  - Go and Python code generators.
- Official Rust SDK (`sdk/rust/`):
  - `SidecarClient` for executing actions over stdio JSON-RPC.
  - `HttpClient` for executing actions over HTTP REST endpoints.
  - Strongly typed `ActionResult` and `Actor` domain structures.
- Polyglot end-to-end showcase (`examples/polyglot/`):
  - Canonical task management specification (`kerangka.json`).
  - Reference backends in Go, Python, and Rust.
  - Reference frontends in React and Flutter with UIDL screen definitions.
  - Docker Compose orchestration for cross-stack execution.

### Changed
- `kerangka init <name>` refuses an unknown starter and suggests the closest one, where it
  used to write the `workspace` starter silently. A workspace starter is written into a folder
  named after the app unless `--output` says otherwise, and the suggested next commands point
  at it.
- `std:approval` keys its transitions by name (`submit`, `approve`, `reject`) and
  `std:masterDetail` is a `list` view with `columns`, the shapes a model document uses. Neither
  could be used before, so no model changes meaning.
- `instantiateTemplate` returns only the expansion and throws when the arguments do not fit.
- `kerangka expand` prints `{ "entities", "views" }`, so an expanded view template is visible.

### Fixed
- **`kerangka serve` enforced no authorization** (ADR-0044 amendment). `KerangkaServer` checked no
  entity permission on REST or MCP, ignored read filters, let MCP create and update store
  unvalidated records, and ran an action from a caller with no actor as admin (or as any roles
  its body named). It now authorizes every path as the Hono adapter does; a request that names no
  actor holds no role, and acting without one is the `devActor` option `kerangka dev` sets.
- The Go, Python, and Dart engines fail closed where they used to fail open. None of them has an
  expression evaluator yet, so a transition with a guard ran as if the guard passed; it is now
  refused with `GUARD_UNSUPPORTED`. The Go REST server enforced no entity permissions, skipped
  read filters, and stored updates unvalidated; it now applies role lists and role maps
  (ADR-0044), answers 501 for a condition or a read filter it cannot evaluate, and validates the
  record an update would store. Their tests now run in CI.
- **Permissions written as a role map were not enforced** (ADR-0044). `canOperate` allowed any
  caller unless the operation's permission was a non-empty list, so
  `"update": { "admin": true, "billing": "status == 'draft'" }` let every role update, and an
  empty list let every role through. A role map now grants `true` roles and decides string
  conditions against the record (the stored one for update and delete); an empty list grants no
  one; a list endpoint refuses a conditional read and points at `readFilter`. `false` is
  accepted in a role map, as the structural layer's message always said.
- A named query's `where` written as text is lowered to the tuple form, as a `readFilter` is.
  It used to reach the store as a string, which the REST evaluator skipped, so the query
  answered with every row. A `where` no store can evaluate is `QUERY_WHERE_INVALID`.
- A view must be a `dashboard`, a `list`, or a `form` (`VIEW_KIND_MISSING`,
  `VIEW_KIND_CONFLICT`), and unknown view keys are reported. `examples/todo` and
  `examples/polyglot` declared `{ "type": "list", "entity": ... }`, which the projector never
  read, so those views had produced no screen; both now use `"list"`.
- The engine reads a decimal in its wire form. A decimal field sent as a JSON string
  (`"150.00"`, PLAN.md §9.1) reached K1 as a string: `price > 0` was false, so guards failed
  closed on every spec-encoded record, and `>= 0` never ran, so constraints failed open. Records
  and action inputs are now decoded by declared type, embedded lines and value types included,
  and a decimal field holding a non-number is `INVALID_DECIMAL`. Four conformance cases cover it.
- Package templates were registered and locked but never expanded, so no model could use one.
- The `commerce` starter's policies ran `Invoice.create` and `Reservation.create`, which it
  never declared, so a freshly initialised project failed `kerangka verify`.

## [0.1.0] - 2026-10-11

### Added
- Core declarative specification model (`@kerangka/k1`) supporting entities, fields, actions, rules, events, and workflows.
- Multi-target compiler (`@kerangka/compiler`) emitting JSON Schema, AsyncAPI, OpenAPI, PostgreSQL DDL, and SQLite DDL.
- TypeScript evaluation engine (`@kerangka/engine-ts`) with state transition checks, decision table execution, temporal effective dating, and event timers.
- Storage adapters for SQLite (`@kerangka/adapter-sqlite`) and PostgreSQL (`@kerangka/adapter-postgres`) with predicate pushdown.
- Transactional outbox bus (`@kerangka/ports`).
- CLI tool (`kerangka`) with `check`, `verify`, `run`, `serve`, `diff`, and decision CSV import/export commands.
- Standalone sidecar HTTP and JSON-RPC daemon (`@kerangka/server`).
- Conformance test harness and automated verification gates.
