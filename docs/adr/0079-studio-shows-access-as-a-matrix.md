# ADR-0079: Studio Shows Access as a Matrix and Manages Roles

- **Date:** 2026-12-25
- **Status:** Accepted
- **Deciders:** The Kerangka Authors
- **Project:** kerangka

## Context

Who may do what is written in many places: `permissions` of entities, traits, and fields, `roles` of actions and
transitions, `navigation`, `includes`, and conditions that ask `actor.roles`. `kerangka access` prints the result
(ADR-0069). Studio could change the grant of one operation, from a step of the API flow, and had no view of the whole
and no way to manage a role.

## Decision

**1. An Access canvas shows the matrix of the compiler.** The inspection carries `accessMatrix` of the compiled model.
Studio computes no answer of its own (ADR-0049). It adds where each row is declared, read from the document.

**2. A cell is edited where its grant is written.** A grant of a trait is changed on the trait, which the canvas says
and names the entities of. It is never copied into an entity. A list stays a list until a condition needs a map,
"always" is written as `true`, and a change that reaches further than the chosen role is confirmed first.

**3. A role is added, described, included, renamed, and deleted as one draft change each.** A rename changes every
place that names the role. A condition is changed where the parser of K1 finds the role compared with `actor.roles`,
and only there, so the rest of the text is as the author wrote it. A delete is refused while the role is used, unless
the author confirms what goes with it. It is refused altogether for a condition, which cannot lose a role without
changing what it says.

**4. An edit that would stop the model from compiling is refused.** So is a rename or delete after which the compiled
model would still name the role, through a def, a template, or a package.

**5. Closing or opening a model shows the difference of the two matrices first.** The host answers the draft
operation without adding it to the draft.

**6. Finding the places of a name is one module for the server and the page** (`usages.ts`), and listing them is one
component, so that other names of the model can use both.

## Alternatives

- **Compute access in the page.** A second reading of the permissions would drift from the engine.
- **Search conditions for the role as text.** A value or a word of the same spelling would be renamed with it.
- **Print a condition again after a rename.** It would lose the author's quotes and spacing.

## Consequences

- The inspection of a model is larger. A cell is `0`, `1`, or the condition.
- A workspace of contexts has no inspection yet, so it has no matrix.
- A role name written by a template argument under another kind of parameter name is found only after the change, and
  refuses it.
