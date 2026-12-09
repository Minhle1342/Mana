# GitNexus Engineering Plan

> Task: Ship a built-in `/init` prompt template that runs the Repository Initialization Agent over the current repository, reading it through codemode when available.
> Evidence verified at commit 9d81bd8cc31839b4839ad9b076349853ea69f19b; GitNexus index 3 commits behind, refresh skipped (compact Feature posture).
> Evidence provenance schema 2; global dirty digest 0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd; cited-path manifest 11 sorted entries; exact generated plan path excluded.

## Objective (§1)

`/init` loads a bundled Markdown prompt (the provided 16-section Repository Initialization Agent) into the current session so the model inspects the repository and generates its initialization guidance, preferring codemode for batched reads when that tool is active. It works in interactive, print and RPC modes.

## Current Behaviour (§2–3) — ≤10 lines

- [verified] Built-ins live in `BUILTIN_SLASH_COMMANDS` (`packages/coding-agent/src/core/slash-commands.ts:19-58`); no `init`.
- [verified] A prompt template is a Markdown file whose filename is the command (`src/core/prompt-templates.ts:150`); `expandPromptTemplate` substitutes arguments (`:325-341`).
- [verified] `reload` merges CLI/settings prompt paths (`src/core/resource-loader.ts:654-659`) and calls `loadPromptTemplates(..., includeDefaults:false)` from `updatePromptsFromPaths` (`:911-920`); `dedupePrompts` keeps the first name and reports a collision (`:1200-1222`).
- [verified] `extendResources` re-runs `updatePromptsFromPaths` with extension prompt paths (`:524-530`).
- [verified] Expansion happens in `_preparePrompt` (`src/core/agent-session.ts:2365-2367`); templates surface in autocomplete (`interactive-mode.ts:983-987`) and the session slash list (`agent-session.ts:3694`).
- [verified] Bundled assets resolve through `src/config.ts` helpers (`getInteractiveAssetsDir` `:494-506`); no prompts helper exists. `copy-assets`/`copy-binary-assets` copy only theme JSON, `assets/*.png`, export-html (`package.json` scripts).

## Findings (§4–5) — load-bearing only

- [graph] `impact(loadPromptTemplates, upstream)` → LOW, 1 direct (`updatePromptsFromPaths`), 16 total; index 3 commits behind.
- [graph] `impact(updatePromptsFromPaths, upstream)` → CRITICAL, 2 direct (`reload`, `extendResources`), 32 total; the change is additive (one extra path) and leaves the signature untouched.
- [verified] `test/resource-loader.test.ts:257` asserts prompt names exactly `["valid"]`; after the change it must include `init`.
- [verified] `docs/prompt-templates.md` documents personal, project, explicit and package sources; a bundled default is a new source.
- No PDG slice: additive path wiring, no central function edited.

## Proposed Changes (§6)

1. New `packages/coding-agent/src/prompts/init.md`: frontmatter `description: Initialize this repository for Pi`; body is the provided Repository Initialization Agent prompt (§1–16), with a `## Tooling` section inserted after the role/boundaries section: "When the codemode tool is active, inspect in batched scripts: `await tools.read({ path })`, `await tools.bash({ command })`, `searchTools`/`describeTool` for unknown arguments; return counts and short excerpts, not whole files. Otherwise use the ordinary `read`, `bash`, `glob` and `grep` calls. Discovery never writes; write only the files this prompt asks you to generate."
2. `src/config.ts`: add `getBundledPromptsDir()` beside `getInteractiveAssetsDir` (`:494`): Bun binary → `join(getPackageDir(), "prompts")`; else `join(packageDir, existsSync(src) ? "src" : "dist", "prompts")`.
3. `src/core/resource-loader.ts` `updatePromptsFromPaths` (`:911`): `const paths = this.noPromptTemplates ? promptPaths : [...promptPaths, getBundledPromptsDir()]`; use `paths` in the empty check and the load call. Appending keeps every user/extension template ahead of the bundle, so a same-name `/init` wins (existing collision diagnostic); `--no-prompt-templates` still excludes it.
4. `package.json`: copy `src/prompts/*.md` → `dist/prompts` in both `copy-assets` and `copy-binary-assets`.
5. `docs/prompt-templates.md`: "Bundled template" section: `/init`, lowest precedence, disabled by `--no-prompt-templates`.
6. `CHANGELOG.md` `[Unreleased]` → `### Added`: built-in `/init` prompt template; note codemode batching.

No edits to `slash-commands.ts` or `interactive-mode.ts`: templates already supply completion and dispatch in every mode.

## Implementation Sequence (§7)

1. Add `getBundledPromptsDir()`; type-check.
2. Append the bundled dir in `updatePromptsFromPaths`; update the exact-list test (`:257`) to `["valid","init"]`.
3. Add `src/prompts/init.md` with the full prompt body (risk: body completeness, §12).
4. Add tests: bundled template loads and expands; user `init.md` shadows it; `noPromptTemplates` excludes it.
5. Add copy entries; run `build:unbundled` and confirm `dist/prompts/init.md`.
6. Docs and changelog, then `npm run check` and the two tests.

## Test Strategy (§8)

- `test/prompt-templates.test.ts`: `loadPromptTemplates({cwd, agentDir, promptPaths:[getBundledPromptsDir()], includeDefaults:false})` → one `init` template, description from frontmatter, body contains `tools.read` and `tools.bash`; `expandPromptTemplate("/init", templates)` returns that body unchanged (no arguments).
- `test/resource-loader.test.ts`: update `:257` to `["valid","init"]` (user paths load before the bundle); new case — `agentDir/prompts/init.md` yields exactly one `init` template whose `content` is the custom text; new case — `new DefaultResourceLoader({cwd, agentDir, noPromptTemplates:true})` after `reload()` has no `init`.
- Commands: `npm run check`; from `packages/coding-agent`: `node "$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js" --run test/prompt-templates.test.ts test/resource-loader.test.ts`; `npm run build:unbundled --workspace packages/coding-agent` then `node -e "require('node:fs').accessSync('packages/coding-agent/dist/prompts/init.md')"`.

## Implementation Context (§11)

```yaml
implementation_context:
  task_summary: "Ship /init as a bundled prompt template that runs the Repository Initialization Agent, using codemode for batched repository reads when active."
  evidence_provenance:
    schema_version: 2
    head_commit: "9d81bd8cc31839b4839ad9b076349853ea69f19b"
    generated_plan_path: "docs/plans/2026-12-08-gitnexus-plan-init-command-prompt.md"
    global_dirty_digest:
      algorithm: sha256
      canonicalization: "gitnexus-evidence-provenance-v2 NUL-framed UTF-8 records"
      value: "0a9c85780067d9afcd0764f307b60891e3cee927ee11eaeb5ec7826d10fd82cd"
    cited_path_manifest:
      - path: "packages/coding-agent/CHANGELOG.md"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:0f66b2f698156a24d3a3a84686e4fab6ab3fdcf937b57e191fd857f95f462c97"
        index_digest: "sha256:0f66b2f698156a24d3a3a84686e4fab6ab3fdcf937b57e191fd857f95f462c97"
        worktree_digest: "sha256:0f66b2f698156a24d3a3a84686e4fab6ab3fdcf937b57e191fd857f95f462c97"
        untracked_digest: absent
      - path: "packages/coding-agent/docs/codemode.md"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:3a96ee10da36395bbd22beb60ac029f8ca8a859f2fd3c3104cfc38f9d5a1f95a"
        index_digest: "sha256:3a96ee10da36395bbd22beb60ac029f8ca8a859f2fd3c3104cfc38f9d5a1f95a"
        worktree_digest: "sha256:3a96ee10da36395bbd22beb60ac029f8ca8a859f2fd3c3104cfc38f9d5a1f95a"
        untracked_digest: absent
      - path: "packages/coding-agent/docs/prompt-templates.md"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:3ca3033678cd7f762d8bf4fff40e52e6c7fce3e5c6f24716105fa7fcbca60267"
        index_digest: "sha256:3ca3033678cd7f762d8bf4fff40e52e6c7fce3e5c6f24716105fa7fcbca60267"
        worktree_digest: "sha256:3ca3033678cd7f762d8bf4fff40e52e6c7fce3e5c6f24716105fa7fcbca60267"
        untracked_digest: absent
      - path: "packages/coding-agent/docs/slash-commands.md"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:67474cdc88f04313847d236e12cdfe3dfa234957c9a4ba0a39eeb7ec433c456a"
        index_digest: "sha256:67474cdc88f04313847d236e12cdfe3dfa234957c9a4ba0a39eeb7ec433c456a"
        worktree_digest: "sha256:67474cdc88f04313847d236e12cdfe3dfa234957c9a4ba0a39eeb7ec433c456a"
        untracked_digest: absent
      - path: "packages/coding-agent/package.json"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:da89b6c7a4994e6584ea5f17a7ab2cf570634e22e639178f65f233b3059a3e79"
        index_digest: "sha256:da89b6c7a4994e6584ea5f17a7ab2cf570634e22e639178f65f233b3059a3e79"
        worktree_digest: "sha256:da89b6c7a4994e6584ea5f17a7ab2cf570634e22e639178f65f233b3059a3e79"
        untracked_digest: absent
      - path: "packages/coding-agent/src/config.ts"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:73a1675b98a1699f2245a71a0daa45aea46f2963129bc29af00e98cc43d2095b"
        index_digest: "sha256:73a1675b98a1699f2245a71a0daa45aea46f2963129bc29af00e98cc43d2095b"
        worktree_digest: "sha256:73a1675b98a1699f2245a71a0daa45aea46f2963129bc29af00e98cc43d2095b"
        untracked_digest: absent
      - path: "packages/coding-agent/src/core/agent-session.ts"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:dca3e176832481da5844d6534b931d7b865cbb2bbf5585f850f442cc49d7a9d9"
        index_digest: "sha256:dca3e176832481da5844d6534b931d7b865cbb2bbf5585f850f442cc49d7a9d9"
        worktree_digest: "sha256:dca3e176832481da5844d6534b931d7b865cbb2bbf5585f850f442cc49d7a9d9"
        untracked_digest: absent
      - path: "packages/coding-agent/src/core/prompt-templates.ts"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:1987cd656104a7a841183f60731d576e74b1ab195f46d83f8011350f696971d8"
        index_digest: "sha256:1987cd656104a7a841183f60731d576e74b1ab195f46d83f8011350f696971d8"
        worktree_digest: "sha256:1987cd656104a7a841183f60731d576e74b1ab195f46d83f8011350f696971d8"
        untracked_digest: absent
      - path: "packages/coding-agent/src/core/resource-loader.ts"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:a86ccc39368837fde0faa57f161d4f47fba1f4e7af0a732f20d46c5ac0b55b03"
        index_digest: "sha256:a86ccc39368837fde0faa57f161d4f47fba1f4e7af0a732f20d46c5ac0b55b03"
        worktree_digest: "sha256:a86ccc39368837fde0faa57f161d4f47fba1f4e7af0a732f20d46c5ac0b55b03"
        untracked_digest: absent
      - path: "packages/coding-agent/src/prompts/init.md"
        object_kind: {head: absent, index: absent, worktree: absent, untracked: absent}
        state: absent
        rename_from: null
        rename_to: null
        head_digest: absent
        index_digest: absent
        worktree_digest: absent
        untracked_digest: absent
      - path: "packages/coding-agent/test/prompt-templates.test.ts"
        object_kind: {head: regular, index: regular, worktree: regular, untracked: absent}
        state: clean
        rename_from: null
        rename_to: null
        head_digest: "sha256:b3600e2d17f3c27fc2e07ff1eaf2c8b00c95ae214cce2071cc90d1083cebf12a"
        index_digest: "sha256:b3600e2d17f3c27fc2e07ff1eaf2c8b00c95ae214cce2071cc90d1083cebf12a"
        worktree_digest: "sha256:b3600e2d17f3c27fc2e07ff1eaf2c8b00c95ae214cce2071cc90d1083cebf12a"
        untracked_digest: absent
  files_to_modify:
    - file: "packages/coding-agent/src/prompts/init.md"
      symbols: []
      intended_change: "New bundled template: frontmatter description plus the Repository Initialization Agent body and a codemode Tooling section."
    - file: "packages/coding-agent/src/config.ts"
      symbols: ["getBundledPromptsDir"]
      intended_change: "Resolve src/prompts, dist/prompts, or prompts/ next to the Bun executable."
    - file: "packages/coding-agent/src/core/resource-loader.ts"
      symbols: ["DefaultResourceLoader.updatePromptsFromPaths"]
      intended_change: "Append the bundled prompts dir last unless noPromptTemplates; no signature change."
    - file: "packages/coding-agent/package.json"
      symbols: ["copy-assets", "copy-binary-assets"]
      intended_change: "Ship src/prompts/*.md as dist/prompts/init.md."
    - file: "packages/coding-agent/docs/prompt-templates.md"
      symbols: []
      intended_change: "Document the bundled template, its precedence, and --no-prompt-templates."
    - file: "packages/coding-agent/CHANGELOG.md"
      symbols: []
      intended_change: "Unreleased Added entry for the built-in /init template."
  tests:
    - file: "packages/coding-agent/test/prompt-templates.test.ts"
      scenarios:
        - "loadPromptTemplates with getBundledPromptsDir() → one init template, frontmatter description, body mentions tools.read and tools.bash"
        - "expandPromptTemplate('/init', templates) → the bundled body unchanged"
    - file: "packages/coding-agent/test/resource-loader.test.ts"
      scenarios:
        - "invalid frontmatter case → prompt names now ['valid','init']"
        - "agentDir/prompts/init.md present → exactly one init template carrying the custom content"
        - "noPromptTemplates: true → reloaded prompts contain no init"
  verification_commands:
    - "npm run check"
    - "cd packages/coding-agent && node \"$(git rev-parse --show-toplevel)/node_modules/vitest/dist/cli.js\" --run test/prompt-templates.test.ts test/resource-loader.test.ts"
    - "npm run build:unbundled --workspace packages/coding-agent"
    - "node -e \"require('node:fs').accessSync('packages/coding-agent/dist/prompts/init.md')\""
  assumptions:
    - "Prompt body is the 16-section text from the request; if its tail is incomplete, ask the user for the remainder before writing the file."
    - "Codemode is opt-in, so the Tooling section keeps the plain read/bash/glob/grep fallback."
  open_questions:
    - "Give bundled templates a distinct source label (e.g. builtin) in completion instead of the synthetic local source? Deferred; no consumer needs it."
  avoid:
    - "Do not add init to BUILTIN_SLASH_COMMANDS or edit interactive-mode.ts dispatch; prompt templates already cover every mode."
    - "Do not reorder dedupePrompts or pass includeDefaults:true; that changes user/global precedence."
    - "Do not bypass evidence-provenance.mjs when publishing this plan."
```

## Assumptions and Open Questions (§12)

- [assumed] The prompt body is the 16-section text from the request; if its tail is incomplete, ask for the remainder before writing the file.
- [assumed] codemode is opt-in, so the Tooling section must keep the no-codemode fallback.
- Open: give bundled templates a distinct source label ("builtin") in completion instead of "local"; deferred, no consumer needs it.
- Deferred: an `/init` variant that accepts arguments; not requested.

## Definition of Done (§13)

- `/init` appears in command completion in interactive, print and RPC sessions and expands to the full prompt.
- A user `~/.pi/agent/prompts/init.md` overrides the bundled one; `--no-prompt-templates` hides `/init`.
- `dist/prompts/init.md` ships in the npm build and next to the Bun binary.
- Both test files pass, `npm run check` is clean, changelog updated.
