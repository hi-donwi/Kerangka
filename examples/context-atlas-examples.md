# Context Atlas Studio examples

These examples use synthetic names and structures. They contain no client snapshots,
credentials, or customer records.

## Launch an example

From the repository root, build Studio once:

```sh
npm run build
```

Then launch one project directory at a time:

```sh
node packages/cli/dist/bin/kerangka.js studio examples/context-atlas-api-only --port 8080
node packages/cli/dist/bin/kerangka.js studio examples/context-atlas-web-only --port 8080
node packages/cli/dist/bin/kerangka.js studio examples/context-atlas-full-stack --port 8080
```

Open the private local launch link printed by the command, then switch between the **Map**,
**Data**, and **API flow** canvases. Stop the host before launching another example.

## What each example shows

| Example | Canvases | What to inspect |
|---|---|---|
| `context-atlas-api-only/` | Map, Data, API flow | Generated HTTP methods and paths, each endpoint's steps and refusals, model actions, and the table behind them. |
| `context-atlas-web-only/` | Map | The authored `/guide` UIDL page as a screen with no API or table behind it. |
| `context-atlas-full-stack/` | Map, Data, API flow | Generated list and form screens linked to the REST endpoints they call and the table those endpoints store. |

Studio builds every canvas from its current inspection result. The API flow canvas reads
Kerangka's generated OpenAPI document; arbitrary external OpenAPI imports and arbitrary
source-code scanning are not enabled by these examples. The full-stack example's journey
file currently reports one journey diagnostic in the toolbar; journeys are not drawn on a
canvas in this phase.

## Privacy boundary

The public files here are reproducible examples only. Studio reads a project
in the local process only and sends its source, generated OpenAPI, and SQL to the browser
tab that holds the launch link; it publishes nothing. Keep real projects and any notes about
them in the project's approved private context storage.
