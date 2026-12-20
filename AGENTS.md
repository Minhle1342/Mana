# Development Rules

## Scope

- `packages/*` are published libraries; `packages/coding-agent` is the `pi` CLI. Root `tsconfig.json` and `vitest.base.ts` alias `@earendil-works/*` to each package's `src`, so most type checks and unit tests run from source; full Chord/Durable suites need built `dist/`.
- `apps/p2` has its own Biome/TypeScript/tests and is outside root checks and tests; `apps/p3` holds docs only. Root workspaces also include the Chord tutorial and coding-agent extension examples.

## Feedback style

- Short, direct, technical prose. Answer a question before editing or running commands; when responding to feedback or analysis, say whether you agree or disagree before describing changes.
- Explain non-trivial designs as problem, concrete trace, then solution; state why the solution is necessary and what is optional. Prefer concrete behavior to abstract summaries. Define unavoidable jargon.
- No emojis or cheerful filler ("Thanks so much @user") in commits, issues, PR comments, or code.

## Judgment rules

- Implement code changes for `packages/coding-agent`, targeting `pi-test.bat`.
- Read files in full before wide changes, before editing unfamiliar files, and for investigations or audits; search snippets are not enough. Re-read changed files as a stranger before reporting.
- Check sibling adapters, providers, and commands before proposing a fix; follow their pattern, or say why you deviate.
- `any` is allowed only when genuinely necessary; Biome's `noExplicitAny` is intentionally off.
- Validate at trust boundaries (wire input, schema-checked arguments and params) only. No `typeof`/`instanceof`/`Array.isArray`/shape guards on values TypeScript already types, and no defensive code against our own modules, callers, or adapters.
- Prefer the shortest readable code: inline one-line helpers with a single call site, no unrequested options or abstractions.
- Read external API types from `node_modules`; never guess them.
- Top-level imports only: no `await import()`, `import("pkg").Type`, or dynamic type imports.
- In `packages/coding-agent`, resolve package assets through `src/config.ts` helpers, never `__dirname` directly; the helpers handle source checkouts, npm installs, and standalone binaries.
- Upgrade an outdated dependency instead of deleting or downgrading code to satisfy its types.
- Ask before removing intentional functionality; don't preserve backward compatibility unless asked.
- Configure keys in `TUI_KEYBINDINGS` (`packages/tui/src/keybindings.ts`) or `APP_KEYBINDINGS` (`packages/coding-agent/src/core/keybindings.ts`); never hardcode `matchesKey(keyData, "ctrl+x")`.
- Regenerate models from `packages/ai/catalog/` (see its README). Never hand-edit `packages/ai/src/models.generated.ts`; its diff from regeneration is fine even with unrelated upstream metadata. Never stage or mine git history for gitignored `packages/ai/src/providers/data/`.

## Chord v2 style

Binding for `packages/chord/src/` and its tests; model on pi-durable's source.

- Files: one concept per file, named after it; no one-helper or grab-bag files. First line says what the file is for. Order: imports, exported types, public entry point, then helpers in use order; constants above first use; blank line between top-level declarations. Split by concept, not size; a second concept is the reason to split.
- Functions: one-line doc comment per export; inline comments explain a non-obvious why, never the next line. One job per short function (about 40 lines needs a reason; one switch over a tagged union is fine). No boolean flag parameters that switch behaviour. Never duplicate lines. Context last: required args, then required `context`/`ctx`, then optional args.
- Types and checks: tagged unions for states and results; casts only for TypeScript-inexpressible invariants with a short why; every remaining check names its trust boundary. Same-host values are plain immutable data, never copied, frozen, or walked; freeze only Chord-owned metadata when a decision says so.
- Cost and memory: no unrequested hot-path walks, copies, compilations, or per-call allocations. Counted work counts through its context, not call sites. Caches are `WeakMap`s keyed by owner, each with a GC test; no module-level strong caches.
- Names and API: use the design vocabulary (`params`, `binding`, `principal key`) and decided `ChordError` codes and reasons; export only what a later layer or app needs; no dev/test modes or unrequested options.
- Tests: one test file per source file, one `describe` per mechanism, layer-spec cases; cost guards via the in-memory telemetry adapter; GC tests for caches and bindings. Each slice adds runnable references in `packages/chord/test/examples/NN-topic.ts` (Durable format: header, commented steps, printed results), one topic each, numbered across slices.
- Slices: read the slice spec, the `slices.md` feature map, and all of `design.md` in full. Put deferred work in that slice's "Carry-over" section in the same change.
- Before reporting: run `npm run check` and the layer's tests.

## Automated checks — do not restate these as rules

- `npm run check` after code changes (not docs): Biome `--write`, pinned deps, runtime deps, TS imports, entry graphs, coding-agent install-lock, `tsc`, browser smoke. Full output, no tail; fix every diagnostic. It does not run tests.
- `tsconfig.base.json` (`erasableSyntaxOnly`, `verbatimModuleSyntax`) enforces erasable TypeScript syntax in the root config's scope.
- `check-pinned-deps` enforces exact versions for direct registry deps; the pre-commit `check-lockfile-commit` gates `package-lock.json` (`PI_ALLOW_LOCKFILE_CHANGE=1` to override); `check:install-lock:coding-agent` verifies the install lock; `check-released-changelogs` in CI keeps released changelog sections immutable.
- Biome's Grit plugin rejects comparing a model's `type` directly to `"chat"`.

## Tests and commands

- Never run `npm test` unless asked or verifying a large-blast-radius change (core architecture, cross-package refactor, shared runtime/layout). Never run full vitest directly: e2e tests activate on endpoint/auth env vars. Use `./test.sh` for all non-e2e package tests; run a single test from its package root (Vitest: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/x.test.ts`; `packages/tui`: `node --test test/x.test.ts`).
- If you create or modify a test, run it and iterate until it passes.
- Built `dist/` is needed for tests and benchmarks that import built packages, Durable's workerd suite, and Chord's process/esbuild tests: `npm run build`, or `build:offline` when model data is hydrated. `build` refreshes model data over the network; never use it to type check or lint.
- `packages/env` tests need `npm run build:daemon --workspace packages/env`. CI order: `npm ci --ignore-scripts`, `npm run build`, `npm run check`, then per-package tests.
- `apps/p2`: `npm --prefix apps/p2 run check` and `npm test` after p2 changes (TUI needs Node 26, browser tests need `CHROMIUM_BIN`).
- Run pi from the checkout with `pi-test.sh` / `.ps1` / `.bat`. `packages/coding-agent/test/suite/` uses `test/suite/harness.ts` plus the faux provider: no real APIs, keys, or paid tokens.
- `npm run test:scripts` covers `scripts/*.test.*`; `npm run test:mcp-conformance` runs the MCP conformance suite.
- Add a comment with the issue number next to regression tests for GitHub issues. Write ad-hoc scripts to a temp file, then delete them.
- Never commit unless the user asks.

## Dependency changes

- Treat npm dependency and lockfile changes as reviewed code.
- Read `undici`'s changelog and release notes for the target version and evaluate the impact before updating.
- Hydrate locally with `npm install --ignore-scripts`; clean/CI-style with `npm ci --ignore-scripts`. Don't run lifecycle scripts unless asked. Refresh `package-lock.json` with `npm install --package-lock-only --ignore-scripts` when dep metadata changes.
- New deps with lifecycle scripts require review and an explicit allowlist entry in `scripts/generate-coding-agent-install-lock.mjs`; never add one silently.

## Git in a shared checkout

- Other pi sessions may be editing other files. Commit only files you changed this session, stage explicit paths, and run `git status` before committing. Never `git add -A`/`.`, `git reset --hard`, `git checkout .`, `git clean -fd`, `git stash`, `git commit --no-verify`, or `git push origin`.
- Commit message: `{feat,fix,docs}[(ai,tui,agent,coding-agent)]: <message>`, optionally multiple lines, informative and concise. `models.generated.ts` may be included alongside your files.
- Push only to `myfork/main`. Resolve rebase conflicts only in files you modified; abort and ask if a conflict is in a file you did not touch. Never force push.

## Guides to load before the work

- Provider changes in `packages/ai`: `.pi/skills/add-llm-provider.md` in full.
- p2/p3 plugins: `apps/p2/docs/plugin-practices.md` and `apps/p2/DEV.md`; p2 UI: `.pi/skills/p2-ui.md`; p3: `apps/p3/docs/README.md` then its listed guides in order; pi interactive mode via tmux: `.pi/skills/interactive-testing.md`; release work: `.pi/skills/release.md`.
- Issues and PRs: `CONTRIBUTING.md` for the contributor gate; `.pi/skills/github-work.md` routes to `.pi/prompts/{is,pr,wr}.md` — read the matching template first. For PRs use `gh pr view/diff/api` and `git show` on fetched refs; don't move the worktree to the PR branch unless asked. Write comments to a temp file and post with `--body-file`; end AI-posted comments with the exact disclaimer from the prompt.
- Issue labels: `pkg:*` for affected packages (`pkg:agent`, `pkg:ai`, `pkg:coding-agent`, `pkg:tui`), all that apply. Close issues via `fixes #n` / `closes #n` in the commit message; repeat the keyword per issue.

## Post-release sync

- After each successful Mana npm release, copy the published release section into `packages/coding-agent/docs/mana-release-notes.md` for `/whatnew` in source checkouts. Keep workspace changelog release sections, versions, and lockfiles unchanged for this sync.

## Changelog

`packages/*/CHANGELOG.md` (not `packages/evals`). Under `## [Unreleased]`: `### Breaking Changes`, `### Added`, `### Changed`, `### Fixed`, `### Removed`. Append to existing subsections instead of duplicating them; new entries go under `[Unreleased]` only; released sections are fixed (CI-enforced); no entry when the target branch is not `main`. Attribution: `Fixed foo bar ([#123](https://github.com/earendil-works/pi/issues/123))` or `Added X ([#456](https://github.com/earendil-works/pi/pull/456) by [@username](https://github.com/username))`.

## User Override

If the user's instructions conflict with a rule here, ask for explicit confirmation before overriding; only then execute.

<!-- gitnexus:start -->
# GitNexus — Code Intelligence

This project is indexed by GitNexus as **pi** (111956 symbols, 661533 relationships, 1369 execution flows).

> Index stale? Run `node .gitnexus/run.cjs analyze --index-only` from the project root — it auto-selects an available runner. No `.gitnexus/run.cjs` yet? Bootstrap with `npx`, `bunx`, or `pnpm dlx` — e.g. `bunx gitnexus@latest analyze` (npm 11 npx crash; #1939).

## Rules

- Run impact (`impact({target: "symbolName", direction: "upstream"})` or `node .gitnexus/run.cjs impact "symbolName" --direction upstream --repo .`) before editing a function, class, or method; report callers, processes, and risk. Never substitute grep for graph analysis.
- Warn on HIGH/CRITICAL `risk` pre-edit; never waive it with `riskSharedAxes`. Treat `risk: UNKNOWN` as unresolved, not an all-clear: an empty caller set can mean unresolvable callers, so confirm via text search before changing or deleting. MCP File omits axes; Graph-RAG expands File.
- Before committing, run `detect_changes({scope: "all"})` or `node .gitnexus/run.cjs detect-changes --scope all --repo .`; `partial: true` or `truncated: true` means re-run. For regression review use `detect_changes({scope: "compare", base_ref: "main"})`. Never commit before this.
- For read-only work use `query({search_query: "concept"})` for concepts/flows, `context({name: "symbolName"})` for a named symbol, and `impact` for blast radius; graph first, text search only for empty/`UNKNOWN`/literals. Rename with the graph-aware `rename` tool, never find-and-replace.
- For security review, `explain({target: "fileOrSymbol"})` lists taint findings (needs `analyze --pdg`).

## Resources

| Resource | Use for |
| --- | --- |
| `gitnexus://repo/pi/context` | Codebase overview, check index freshness |
| `gitnexus://repo/pi/clusters` | All functional areas |
| `gitnexus://repo/pi/processes` | All execution flows |
| `gitnexus://repo/pi/process/{name}` | Step-by-step execution trace |

## CLI

| Task | Read this skill file |
| --- | --- |
| Understand architecture / "How does X work?" | `.claude/skills/gitnexus-exploring/SKILL.md` |
| Blast radius / "What breaks if I change X?" | `.claude/skills/gitnexus-impact-analysis/SKILL.md` |
| Trace bugs / "Why is X failing?" | `.claude/skills/gitnexus-debugging/SKILL.md` |
| Rename / extract / split / refactor | `.claude/skills/gitnexus-refactoring/SKILL.md` |
| Tools, resources, schema reference | `.claude/skills/gitnexus-guide/SKILL.md` |
| Index, status, clean, wiki CLI commands | `.claude/skills/gitnexus-cli/SKILL.md` |

<!-- gitnexus:end -->
