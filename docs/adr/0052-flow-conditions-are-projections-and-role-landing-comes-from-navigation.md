# ADR-0052: Flow Conditions Are Projections, and Role Landing Comes from Navigation

- **Status:** Accepted
- **Date:** 2026-12-03

## Context

Kerangka Studio is a canvas console over the source bundle (ADR-0049). Its next canvas,
Frontend, draws how a person moves through the application. The reviewed mockups drew four
kinds of decision node on that path:

- "Signed in?"
- "May this role open the page?"
- An in-page check, such as "Is the status draft?" before a Submit button
- "Route by role", which sends a manager to approvals and an employee to their own requests

A free-standing condition node that stores its own expression would be a second program:
the same rule written once in the model or the page and again in a canvas file, with two
places to change it. ADR-0050 refused exactly that for journeys.

Three of the four checks already have an owner:

- Signed-in state and the actor belong to the host (ADR-0047).
- Whether an actor may open a screen is decided by the entity's permissions when the screen
  is requested: a list requires read, a create form requires create, and a record requires
  read and the read filter (ADR-0045).
- Whether an action is available in a state belongs to the transition: its `from` states
  and its guard. A check that only changes presentation belongs to the page's UIDL document.

Route by role has no owner. `navigation` is a list of view ids. The UIDL projection turns it
into one Navbar shared by every role, and nothing chooses where a role lands.

## Decision

A decision node on a Studio canvas is a **projection of an existing owner**. It never stores
logic of its own. The only new construct is a role filter on navigation entries.

| Canvas node | Owner | Canvas behavior |
|---|---|---|
| Signed in? | The host session | A fixed gate; not editable |
| May this role open the page? | The entity's permissions and read filter | Derived; editing it edits `permissions`, the same draft operation the API flow canvas uses |
| Is this action available in this state? | The transition's `from` states and guard | Derived; editing it edits the transition |
| A presentation-only condition | The page's UIDL document | Edited in the page, addressed by pointer as in ADR-0050 |
| Route by role | `navigation` entries | Derived from the entry order and role filters |

`navigation` accepts an object entry beside a view id:

```json
"navigation": [
  "home",
  { "view": "approvals", "roles": ["manager"] },
  { "view": "requests", "roles": ["employee", "manager"] }
]
```

1. A string entry is shown to every role, as today. Existing models compile unchanged.
2. An object entry names an existing view and, optionally, the roles that see it. An unknown
   view or role is a compile error.
3. A role's landing page is the first entry that role can see. A role that can see no entry
   has no landing page and no Navbar entries.
4. A role filter on navigation is presentation, not authorization. Screens stay authorized
   by the entity's permissions. `kerangka verify` warns when an entry that names roles shows
   one of them a screen it lacks the permission to open: a list needs `read` without a
   condition, and a create form needs `create`, which may be conditional. Entries without
   roles are not checked, so existing models verify as before.
5. A navigation entry accepts no condition, guard, or expression.

## Alternatives

| Alternative | Reason not selected |
|---|---|
| A Condition node with its own expression, stored in a Studio file | A second program: the rule would exist twice and the copies could disagree (ADR-0050) |
| A `guard` expression on each view | Duplicates permissions and read filters, giving access two sources of truth |
| A `home` map on `roles` | `roles` is a list of names; a map changes its shape for one feature, while navigation already orders the views |
| Route by role in the UIDL document only | A generated screen has no stable document (ADR-0045), and the host would not know the landing page |

## Consequences

### Positive

- Every condition on the canvas traces back to the model, the host, or the page it came
  from, so the canvas cannot disagree with what runs.
- Route by role is declarative and reviewable as a diff, with no new expression language.

### Negative

- A condition with no owner cannot be drawn until it is authored in the model or the page.
- The compiler, the UIDL projection, and every host that serves a landing route must
  implement the role filter.

### Neutral

- Models without object entries compile and render as before.
- The engine and the expression language are unchanged.

## Follow-up

- Compiler: accept and validate object entries in `navigation`, and emit the role warning.
- UIDL projection and hosts: filter the Navbar for the actor's role and resolve the landing
  route, with screens still compiled per request (ADR-0045).
- Studio Frontend canvas: draw these projections, confirm that the preview's safe catalog
  admits the UIDL conditional and navigation features it shows, and restore the preview
  isolation browser tests before embedding the preview.
