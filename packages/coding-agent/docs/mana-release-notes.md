# Mana npm release notes

## [1.6.6] - 2026-12-19

### Fixed

- Updated `cross-spawn`, `minimatch`, and `semver` to address npm audit findings, including Windows subprocess injection vulnerabilities.
- Fixed importing the SDK from the published Mana npm package by pointing its entry to the bundled SDK.

## [1.6.5] - 2026-12-19

### New Features

- **Isolated subagents.** Configure reusable [Markdown profiles](docs/agents.md#markdown-profiles) and give parallel children [private Git worktrees](docs/agents.md#private-git-worktrees) with non-overlapping file claims.
- **Switch tabs without losing live state.** Running tools, compaction, and side questions keep their state when you switch away and back. See [tab keybindings](docs/keybindings.md#tabs).
- **Generate project instructions with `/init`.** The [bundled prompt](docs/prompt-templates.md#bundled-template) inspects the repository and accepts extra instructions on the command line.
- **Choose a startup backdrop.** Pick Grid or Sunset in `/settings`; Mana remembers your choice. See [terminal and display settings](docs/settings.md#terminal-and-display).

### Added

- Pasted clipboard images now appear as compact `[Image #n]` markers in the prompt editor instead of the full temp file path; the marker expands to the path on submit.
- The personal image-attachment extension no longer previews images above the editor. It attaches images on send and shows `[Image #n]` in the chat without changing the prompt sent to the model.
- Added a [built-in `/init` prompt template](docs/prompt-templates.md#bundled-template) that inspects the repository and generates project instructions for future coding agents. It accepts instructions after `/init` and batches reads through codemode when that tool is active.
- Added a selectable startup background theme (`backgroundTheme` in `/settings`): switch between the current perspective-grid scene and a colorful sunset-over-sea scene; the choice applies immediately and persists.
- The interactive UI now streams the compaction summary while `/compact` or auto-compaction is running.
- Added optional user Markdown profiles to Durable `agents` run and spawn requests. Children keep their resolved settings across recovery.
- Added optional `ownedFiles` to Durable and example Process subagents. Opted-in children run in retained detached Git worktrees, and concurrent batches reject overlapping file claims. The coding-agent SDK also exports helpers for creating these worktrees and validating file claims. See [private Git worktrees](docs/agents.md#private-git-worktrees).
- Added GPT-6.3 Astra to the OpenAI and OpenAI Codex model lists. The OpenAI list also includes three Healthcare configurations and GPT-6.2 Astra for Law for accounts with eligible API access. None of these additions are listed as Azure deployments.
- Added a persistent Codemode on/off toggle in `/settings`. Codemode is on by default; changes apply to the next turn without restarting.

### Changed

- When `Alt+G` backgrounds a shell command, the tool result asks the agent to continue the current task with steps that can run while the command is still in progress.
- Dragging to select text in the fullscreen prompt editor copies it on mouse release when `fullscreenCopyOnSelect` is enabled.
- In Contract tools mode, clicking `Using subagentâ€¦` opens live details without expanding other tools.
- `/agents` previews the selected subagent's status and metadata beside the list, or below it on narrow terminals.
- Grouped this checkout's `/grill-me` prompt, skill, question picker, and image extension into the local `personal-tools` Pi package.

### Fixed

- Fixed automatic tab naming when an extension replaces the system prompt or a model omits the title tag. Untitled tabs fall back to a short label derived from the starting message, using the typed command instead of its expanded template and the text of a custom message instead of its type.
- Fixed codemode scripts that declare `const` or `let` named `tools` or `console` failing with `SyntaxError: invalid redefinition of parameter name` before they ran ([#11878](https://github.com/earendil-works/pi/pull/11878) by [@arajkumar](https://github.com/arajkumar))
- Fixed switching between session tabs while a tab is streaming dropping its in-flight message and pending tool rows from view, which made the still-running task look interrupted. The streaming state is now re-mounted when a tab becomes active again, and the process-global HTTP dispatcher is no longer replaced on every tab switch when the idle timeout is unchanged. The editor working indicator is now tracked per session tab, so a tab finishing in the background no longer leaves a stale "Working" bar on the editor. The same per-tab tracking now covers the compaction and branch-summary bars, and a `/btw` question is parked per tab across switches instead of being aborted.
- Fixed the command palette clearing the editor draft when opening selectors such as `/model` and `/thinking`.
- Fixed context notes showing their internal framing text in the chat transcript.
- Fixed the subagent example losing text blocks, rewriting dollar sequences in chains, exceeding command-line limits on large tasks, and reporting success without an answer.
- Fixed late stop and archive requests overwriting completed Durable child results.
- Fixed transient status messages hiding the start screen before a conversation begins.
- Fixed spurious collision warnings when a user or project prompt overrides a bundled prompt such as `/init`.
- Fixed Radius's missing public default by using GLM-5.4. After login, Mana waits for the account catalog and still prefers `balanced` when available.
- Corrected the npm README to install Mana rather than upstream Pi and explain how to make `mana.cmd` available on Windows.
- Fixed `/resume` leaving the previous tab label instead of showing the resumed session's saved name.
- Fixed unsent editor drafts carrying over between tabs. Each open tab now keeps its own draft until it is closed.
- Fixed `/whatnew` in source checkouts to show the newest published Mana notes instead of relying on the workspace version.

### Removed

- Removed GPT-5, GPT-5 Mini, GPT-5 Nano, GPT-5 Pro, GPT-5 Chat Latest, o3, and o3 Pro from the OpenAI API model list after their shutdowns. Azure deployment listings are unaffected.

## [1.6.4] - 2026-12-18

### Added

- Added `/update` to Mana's start screen for global npm installs. It appears only when npm reports a newer stable release, and offers confirmation, verified progress, and an optional restart. Mana shows release notes after an update; `/whatnew` reopens the installed version's notes.

### Changed

- The subagent example now recommends automatic delegation only for parallel batches of at least two independent tasks, unless the user explicitly requests subagents.
