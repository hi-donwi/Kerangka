# Contributing to Kerangka

Thank you for your interest in contributing to Kerangka! Kerangka is building an open standard and multi-language SDK family for software logic and UI.

## Code of Conduct

We are committed to providing a friendly, safe, and welcoming environment for everyone, regardless of background, identity, or experience level. Be respectful, constructive, and open to feedback.

## How Can You Contribute?

1. **RFCs (Proposing Features or Spec Changes):**
   - Check existing discussions and RFCs in `rfcs/`.
   - Copy `rfcs/0000-template.md` to a new branch, fill in your proposal, and submit a PR for public review.
2. **Conformance Cases (Data-driven Tests):**
   - Kerangka's conformance suite is data, not code. Adding new edge cases in `conformance/` helps ensure identical semantics across TypeScript, Java, Python, Dart, and Go.
3. **Engines and Adapters:**
   - Implement storage, bus, cache, or connector adapters against our published port test kits.
4. **Documentation & Learning:**
   - Improve guides, fix typos, translate exercises in `learn/`, or author reference application examples.

## Ground Rules

- **English:** Every tracked file, specification document, code comment, and commit message must be in English.
- **Conventional Commits:** Use structured commit messages: `feat:`, `fix:`, `docs:`, `spec:`, `test:`, `refactor:`, `chore:`.
- **Tests First:** Any behavioral change or bug fix must include a reproducing conformance case or unit test that fails without the change.
- **Concept Budget:** We strictly limit the specification to 25 core concepts. Propose new features with caution and explain their concept-budget impact.
- **No Credentials:** Never commit credentials, private keys, or private client identifiers.

## Development Workflow

1. Fork the repository and create your feature branch:
   ```bash
   git checkout -b feat/my-improvement
   ```
2. Run the gate:
   ```bash
   npm run typecheck
   npm test
   npm run build
   npm run examples:verify -- --source
   npm run examples:verify
   ```
   `typecheck` and `npm test` read the workspace from **source** — `paths` in
   `tsconfig.json` and aliases in `vitest.config.ts` — so you do not need to build before
   running them, and they cannot pass against a build from before your change. Two tests
   do spawn a real process and need the build: the Python sidecar smoke, and the
   cross-process session tests. `test/workspace-resolution.test.ts` fails if that mapping
   stops covering the workspace, so keep it in step when you add a package. The source
   examples mode uses those aliases to verify the current TypeScript without depending on a
   potentially stale CLI build; the default mode checks the built CLI.
3. Commit your changes adhering to Conventional Commits:
   ```bash
   git commit -m "feat(spec): add support for range constraints on decimals"
   ```
4. Push to your fork and submit a Pull Request. Maintainers will review and assist you!

## Packing the public artifact

`npm run pack:public` writes the `kerangka` tarball to `dist/`, with every third-party library
taken from `package-lock.json`. To try a `uidl-runtime` build that is not released yet, and so
can carry the same version as the published one, name its tarball. The pages for the browser are
built from `node_modules`, so install that build there first:

```bash
tar -xzf uidl-runtime.tgz --strip-components=1 -C node_modules/uidl-runtime
npm run build
npm run pack:public -- dist --uidl-runtime uidl-runtime.tgz
```

Packing fails if the tarball is another package, is outside the declared range, declares other
dependencies than the locked copy, or differs from the installed one. Release a new `uidl-runtime`
version and update the lock before publishing: the option is for checking a candidate.
