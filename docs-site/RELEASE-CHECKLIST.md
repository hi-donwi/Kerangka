# Docs Release Checklist

Publication requires explicit owner permission. Every step below is preparable without
publishing; the publish step itself waits for the C3 review.

## Gates

| Gate | Scope | State |
|---|---|---|
| C1 | Docs shell, first-model tutorial, sample contract | awaiting owner review |
| C2 | Live execution required: disposable workers, bounded inputs/output, no host I/O, source-only fallback | awaiting owner review |
| C3 | Pre-publication review: attribution, security limitations, versioned paths, artifact | awaiting owner review for v0.8.1; approved for v0.2.0 on 2026-12-23 |

## Checks before a release

Run from the repository root unless a step names another directory.

```bash
# 1. Product
npm run build
npm run typecheck
npm test
npm run test:conformance
npm run examples:verify

# 2. Samples and projections
node scripts/verify-samples.mjs
node scripts/generate-samples.mjs

# 3. Docs site (Node.js >=22.23.4)
cd docs-site
npm ci
npm run audit:security
npm run verify
npx playwright install chromium --only-shell
npm run test:e2e

# 4. Kitchen sink
cd ../kitchen-sink
npm ci
npm run audit:security
npm run typecheck
npm run build
npm run test:e2e
```

All four groups must be green, and the CI run on the release commit must be green as
well. Record the CI run id in the evidence table below.

The audit gates include development tools and reject high/critical findings and scanner
errors. A passing threshold gate does not mean the complete audit has no findings.
The 2026-10-18 upgrades removed the known critical/high findings: Astro 7.4.0,
Starlight 0.42.6, and kitchen-sink Vite 6.4.4. See the package READMEs for migration
requirements and the latest audit result.

## Release steps

1. Confirm the version. Root `package.json` and `docs-site/package.json` must agree with
   the version being released.
2. Edit `docs-site/release.json`:
   - `"channel": "release"`
   - `"basePath": "/Kerangka/docs/v<version>"`
   - `"outDir": "./dist/Kerangka/docs/v<version>"`
3. Run every check above and record the CI run id.
4. Build the artifact: `cd docs-site && npm run verify`. The artifact is
   `docs-site/dist/Kerangka/docs/v<version>/`.
5. Create the `/Kerangka/docs/latest/` alias pointing at the released version. This is decided at
   release time (copy of the built tree or host-level redirect) because the preview
   build must never shadow a released version.
6. **Publish only after C3 approval.** Publishing is a separate, explicitly approved
   action; nothing in this repository publishes on its own.
7. Reset `release.json` to `"channel": "preview"` on `main` if the release branch is
   kept, so daily builds stay on the preview path.

## Earlier release evidence (v0.1.1)

| Item | Value |
|---|---|
| Release version | 0.1.1 |
| Release commit | `b956147` |
| CI run id | `39336791528` |
| Artifact path | `docs-site/dist/Kerangka/docs/v0.1.1/` |
| Published site | https://hi-donwi.github.io/Kerangka/docs/v0.1.1/ |
| Pages branch | `gh-pages` at `788e353` |
| C1 review | not separately recorded |
| C2 review | not separately recorded |
| C3 review and publish approval | owner requested publication |

## Previous release evidence (v0.2.0)

| Item | Value |
|---|---|
| Release version | 0.2.0 |
| Release commit | `4b9109d`: tag `v0.2.0` (`c6eb3f5`) and the corrections of the docs review |
| CI run id | `51348029126` |
| Security audit | 2026-12-23: no finding in the root, the docs site or the kitchen sink |
| Artifact path | `docs-site/dist/Kerangka/docs/v0.2.0/` |
| Published site | https://hi-donwi.github.io/Kerangka/docs/v0.2.0/ (2026-12-23); `latest` points to it |
| Pages branch | `gh-pages` at `fe63a6b` |
| C1 review | not separately recorded |
| C2 review | not separately recorded |
| C3 review and publish approval | owner approved publication after the preview |

The candidate of v0.1.11 (`9339484`, CI run `48764245447`) was never published. v0.2.0 replaced it.

## Candidate release evidence (v0.8.1)

The candidates of v0.3.0, v0.3.1, v0.4.0, v0.5.0, v0.5.1, v0.6.0, v0.7.0 and v0.8.0 were never published. This release replaces them.

| Item | Value |
|---|---|
| Release version | 0.8.1 |
| Release commit | tag `v0.8.1` (`e27a0a6`) and the corrections of the docs review |
| CI run id | `51688667345` for the tag; that of the corrections is recorded with the publication |
| Security audit | 2026-12-25: no finding in the root, the docs site or the kitchen sink |
| Artifact path | `docs-site/dist/Kerangka/docs/v0.8.1/` |
| Published site | not published; `latest` points to v0.2.0 |
| Pages branch | current published site remains on `gh-pages` at `fe63a6b` |
| C1 review | awaiting owner review |
| C2 review | awaiting owner review |
| C3 review and publish approval | awaiting owner review |

## Known follow-ups

- UIDL-Runtime renders generated screens in a read-only preview. That preview is not
  the engine execution slice.
- Mid-tier mobile TTI is measured at 412x823, 2x scale, 4x CPU, and Slow 4G. A local
  run on 2026-10-20 was under 1.1 s. CI asserts an 8 s regression ceiling. Sample deep
  links are in place.
- `/Kerangka/docs/latest/` is a redirect to v0.2.0 on the published `gh-pages` branch.
- Portal coverage: `docs/reference-applications.md` and `docs/usability-protocol.md`
  are published under Reference.
- Studio guide: the public read-only workflow is documented in docs/studio/read-only.md;
  the portal links to that guide from its Overview and first-model tutorial.
