# agentHerd

agentHerd runs a self-planning team of seven Claude Code agents (lead, researcher, designer, frontend, backend, QA, reviewer) on the folder you are in. You give it a goal, the lead breaks it into tasks, the others pick them up in their own git worktrees, and the reviewer checks the results. Finished work is merged into a separate `agentherd` branch. One background daemon runs per folder, and you watch it in the terminal or in a web dashboard.

## Requirements

- Node 22 or newer
- [Claude Code CLI](https://claude.com/claude-code) installed and logged in or configured for a provider (see [Providers](#providers)). By default agentHerd does not unset `ANTHROPIC_API_KEY`, so if that variable is set in your shell, runs are billed to that key instead.
- git (a folder that is not a repo gets `git init` and an initial commit of all its files)

## Install

```sh
git clone https://github.com/MelchnerRoman/agentherd.git agentHerd
cd agentHerd && npm link
```

## Usage

```sh
cd your-project
agentherd
```

The first time, it asks what the team should build (an idea, a direction, or empty to have them study the existing code and improve it), then **when it is done** (optional, e.g. "login works, 3 pages, tests pass"). In an empty folder, an empty goal asks again, since there is no code to study.

A new project with a goal starts with a **kickoff brief**, the way an agency would. The researcher writes `docs/BRIEF.md` (who it is for, features split into MVP and later, screens, tech stack with reasons, risks, a proposed definition of done) and the designer writes `docs/DESIGN.md`. Then the Lead asks you to approve. Nothing is built until you answer; say what to change, or "skip the brief". The proposed definition of done is used if you gave none. Untick **Start with a brief** on the home page to skip it.

**The Lead can ask you questions** when a decision is really yours (taste, scope, money, accounts or keys). The question shows on the dashboard, in the terminal view and on the home page, and your next message to the Lead answers it. The team keeps working on anything that does not depend on the answer. Only the Lead asks.

When the Lead finds the goal reached (all points of the definition of done met, or the goal itself if you gave none) and nothing is open, **tests decide**: if there is a definition of done, QA first writes acceptance tests for it (`tests/acceptance/`, listed in `docs/ACCEPTANCE.md`, with points that cannot be automated marked manual), and agentHerd runs them. If they fail, the Lead gets the failures and plans fixes; after 3 failed rounds the team pauses anyway. Changing the definition of done makes the tests get rewritten. Once they pass, the team **pauses with "goal reached"** so it stops using tokens. Send a message ("now add dark mode") or press Resume to keep going. Then you see a live view: the project status, the task board, and what each agent is doing. The team keeps working in the background if you close the terminal; run `agentherd` again to re-attach.

Type a sentence at the prompt to send a wish to the Lead ("add dark mode"), or prefix with `@designer`, `@frontend`, `@backend`, `@qa`, or `@researcher` (e.g. `@frontend tighten header spacing`) to assign a direct task straight to that agent with a fresh, isolated context (skipping the Lead and without dragging along the global project goal). Slash commands:

| Command | What it does |
| --- | --- |
| `/pause`, `/resume` | pause or resume the team |
| `/agents N` | allow at most N agents at once (1 to 6) |
| `/restart ID` | put a task (blocked, stuck or running) back in the backlog with fresh attempts; its work so far is kept |
| `/clear` | remove every task waiting in the backlog |
| `/merge yes` | merge the team's work into your checked-out branch |
| `/done <text>` | set the definition of done (`/done` alone clears it) |
| `/model <role\|all> <name>` | pick the model for one role (`/model reviewer haiku`) or for every agent at once (`/model all claude-sonnet-5-5-high`); `default` goes back to automatic tiering |
| `/budget <usd\|off>` | set an optional per-run USD spend cap (`--max-budget-usd`) |
| `/stats` | show token breakdown, cache hit rate, and cost-saving counters |
| `/hub` | open the home page with all projects |
| `/tasks` | list all tasks |
| `/task <id>` | show one task (e.g. `/task 3`) |
| `/web` | open the dashboard in your browser |
| `/stop` | stop the team and its background process |
| `/quit` | leave the view, the team keeps working |
| `/help` | list the commands |

## Home page

`agentherd hub` opens http://localhost:4320: every project agentHerd has run in, with its status, task counts and tokens used. Start, stop and switch teams there, or start a new project from a folder path, a goal and a definition of done. Only one team runs at a time; starting one stops the others. The dashboard of each project links back to it ("All projects"). Each project's dashboard also has a model picker per agent, the definition of done, and token counts per agent and task.

From the shell: `agentherd stop` stops the team, `agentherd web` opens the dashboard (port 4321, or the next free one up to 4340; it only answers requests addressed to `localhost` or `127.0.0.1`), `agentherd help` shows usage. If the dashboard loses its connection it retries for about 13 seconds before showing "Team stopped", and reloads by itself when the team comes back.

## Getting the work

The team works on a branch called `agentherd`, created from your current commit. It never pushes and never touches your branch or your checkout. The team only sees committed code, so commit your changes before starting it. To take the result:

```sh
git merge agentherd
```

The dashboard, the home page and the terminal view show what is not merged into your branch yet (for example "3 finished tasks not merged into main yet"), and each done task shows "in main" or "not in main yet". It updates within 5 seconds after you merge.

Or press **Merge into main** (your checked-out branch) in the dashboard or on the home page, or type `/merge yes` in the terminal view. It adds one merge commit, refuses if you have uncommitted changes, and if there is a conflict it changes nothing and asks you to run `git merge agentherd` yourself. Undo a merge with `git reset --hard ORIG_HEAD`.

## Quota tips

- Use `/agents 2` (or 1) to spend your subscription more slowly. Each role runs one agent, so the limit only matters when several roles have work; raising it asks the Lead to plan more in parallel.
- Talk directly to a worker with `@frontend`, `@backend`, `@qa`, or `@researcher` (or pick the agent in the dashboard's **Send to** menu) to skip a Lead planning turn and run that task in a fresh, isolated context instead of repeating the whole project goal. Mention file paths (e.g. `@backend src/daemon.js add /api/health`) and agentHerd automatically passes them as focus files; finishing a direct task does not wake the Lead.
- Agents start ultra-lean: `--system-prompt` replaces Claude Code's interactive default prompt, `--no-session-persistence` keeps every run isolated, Lead and Reviewer drop `Bash` entirely (Lead gets a pre-injected repo file snapshot), and `WebSearch`/`WebFetch` are only loaded for Researcher or tasks that explicitly need web docs.
- Automatic cost/performance tiering: `small` tasks, Researcher runs, and small/medium diff reviews (up to 150 lines) run on Haiku with low effort (or the active provider's fast Haiku-tier model) and automatically escalate to Sonnet on retry or rejection. Clean diffs up to 80 lines are reviewed in zero-tool single-pass mode (`--tools ""`).
- Small changes (15 lines or fewer) and changes that only touch docs or tests merge without a review; merge conflicts are detected via `git merge-tree` before spending Reviewer tokens; lockfiles and minified files are excluded from review diffs; and runaway or alternating tool loops and tool-call caps stop stuck agents automatically.
- Set a per-run USD ceiling with `/budget 0.50` (`/budget off` to clear), and inspect cache hit rates and savings anytime with `/stats`.
- The team works on your current code: every minute it merges new commits from your checked-out branch into its `agentherd` branch. If they conflict with the team's work, nothing is changed and a task resolves the conflict instead. That task's agent gets the merge with its conflict markers, and it merges only once no markers are left and the full test suite passes.
- Updates apply themselves: every running team and the home page check agentHerd's own code every 5 seconds. After an edit has settled for 10 seconds, the new code is checked to load. Each team then waits for its running agents to finish without starting new ones, and restarts on the same port, so open dashboards reconnect. Code that doesn't load is reported in the activity feed, and the team keeps running the old code.
- Fail-first test check: when Frontend or Backend change code, they must return a `testCommand`. agentHerd runs it on the branch, where it must pass, and again with their non-test changes reverted, where it must fail, before any Reviewer tokens are spent. A worker can opt out with `"none: <reason>"`, and the Reviewer then sees and judges that reason.
- Weakened-test flag: diffs that remove assertions, or add `skip`/`xfail`/`#[ignore]` to test files, are never merged without a review, and the Reviewer gets them listed.
- Failure IDs: every failure gets a short ID such as `F-3a9c1e` (numbers and hashes are ignored). A task blocks at once when it hits the same failure twice, or one that another task is already blocked on, and the Lead is told to plan one fix for the whole group.
- **Designer:** owns the look. It keeps `docs/DESIGN.md` and one design-token file (colors for light and dark, type scale, spacing, radii), designs empty, loading and error states, checks contrast and keyboard focus, and judges screenshots for polish, not just breakage. The Lead plans a designer task before a new screen gets built, and a polish pass after.
- **Preview:** the dashboard's **Preview** button runs the team's current app from its branch, before you merge. A `dev`, `start` or `preview` script in `package.json` runs as a dev server (packages are installed first if missing, without touching the lockfile); a plain `index.html` (in `dist/`, `build/`, `public/`, `web/`, `site/` or the root) is served by the dashboard itself. The dashboard also shows the latest screenshots, and links to the brief, design and acceptance docs.
- **Native and mobile screenshots:** for a macOS app, agents run `node <agentHerd>/src/tools/shot-mac.js out.png -- path/To.app`, which opens the app, captures only its window, and quits it. The window shows on your screen for a few seconds, and the terminal that started agentHerd needs Screen Recording permission (System Settings → Privacy & Security), or the picture comes out empty. iOS uses `xcrun simctl … io booted screenshot`, Android a headless emulator with `adb`.
- **Generated images:** for sprites, backgrounds, photos and app icons, agents run `node <agentHerd>/src/tools/image.js "<prompt>" out.png`, which uses the first key set where agentHerd runs: `HF_API_KEY_ID` + `HF_API_KEY_SECRET` ([Higgsfield](https://docs.higgsfield.ai) Soul; the size picks the closest aspect ratio and 720p or 1080p), `FAL_KEY` (fal.ai FLUX schnell) or `OPENAI_API_KEY` (gpt-image-1). Images that come back as JPEG are converted to PNG. Enter the keys under **Settings** on the home page (or **API keys** on a project's dashboard): they are saved in `~/.agentherd/keys.json`, readable only by you, win over the shell's, and apply from the next agent run on. The page only ever shows whether a key is set and its last 4 characters. Without a key they draw SVG. Every generated file and its prompt go into `docs/ASSETS.md`.
- Visual checks for web UIs (sites, web apps, browser games): Frontend and QA run a headless browser through Playwright, save desktop and mobile screenshots to `.agentherd-shots/` (never committed), and look at them before they finish. The Reviewer gets the screenshots too, so a change with screenshots is always reviewed, and the dashboard shows them in the task's details. Native app windows are not covered.
- Team rules: the Lead sees recent reviewer rejections and turns repeated mistakes into `.agentherd/rules.md`, which every worker and Reviewer prompt includes. You can edit that file yourself.
- Pin a specific model on any role with `/model <role> <name>`, or on all agents at once with `/model all <name>` (the **Model** menu next to **Provider** in the dashboard). A per-agent pick wins over the all-agents pick. If one provider or model hits its usage limit, pick another model or provider and the team resumes at once instead of waiting for the reset.
- The dashboard shows tokens (and USD cost when reported) per agent and per task, and the home page per project.
- When a usage limit is hit, the team pauses, puts the task back, and resumes at the reset time the CLI reports (otherwise after about 15 minutes).
- If another provider is configured, `/provider <name>` switches to it without restarting the team.

## Providers

Every agent run uses either the installed `claude` CLI (Anthropic subscription, API key, Bedrock, Vertex, Kimi, Moonshot, OpenRouter, GLM) or the **Google Antigravity CLI (`agy`)** for your Google AI / Gemini 4 Neon subscription.

### Google Antigravity (Gemini 4 Neon subscription — default)

The built-in `antigravity` profile is the default provider. It uses the official Antigravity CLI (`agy`) and shares your local Antigravity App keyring sign-in automatically (no API key required):

1. Install the Antigravity CLI once (if not installed yet):
   ```sh
   curl -fsSL https://antigravity.google/cli/install.sh | bash
   ```
2. Run `agentherd` as usual (or switch anytime between providers with `/provider antigravity`, `/provider claude`, etc., or the dashboard's **Provider** menu).

Automatic cost/performance tiering maps `small` tasks, Researcher runs, and small reviews to `gemini-4-neon-low`, standard tasks and Lead planning to `gemini-4-neon-medium`, and complex tasks or retries to `gemini-4-neon-high`. Override any role anytime with `/model <role> gemini-4-neon-xhigh` or `/model reviewer gemini-4-carbon-low`, or customize tiers in `.agentherd/providers.json`:

```json
{
  "profiles": {
    "antigravity": {
      "models": { "default": "gemini-4-neon-medium", "fast": "gemini-4-neon-low", "heavy": "gemini-4-neon-high" }
    }
  }
}
```

### Claude Code & Anthropic-compatible providers

A provider profile is a named set of environment variables plus optional model overrides, defined in `.agentherd/providers.json` (local, git-ignored):

```json
{
  "profiles": {
    "anthropic": { "label": "Anthropic API key", "env": { "ANTHROPIC_API_KEY": "sk-ant-..." } },
    "glm": {
      "label": "Z.ai GLM",
      "env": { "ANTHROPIC_BASE_URL": "https://api.z.ai/api/anthropic", "ANTHROPIC_AUTH_TOKEN": "..." },
      "models": { "default": "glm-4.6", "researcher": "glm-4.5-air" }
    },
    "bedrock-eu": {
      "label": "Bedrock (EU)",
      "env": { "CLAUDE_CODE_USE_BEDROCK": "1", "AWS_REGION": "eu-central-1" }
    }
  }
}
```

Built-in profiles: `antigravity` (Google Antigravity CLI `agy` with Gemini 4 Neon, the default), `claude` (Claude Code current login/env), `subscription` (ignore `ANTHROPIC_API_KEY` and use the Claude login), `anthropic` (needs `ANTHROPIC_API_KEY` in the daemon's environment), `bedrock`, `vertex`, `kimi`, `moonshot` and `openrouter`. A profile replaces the daemon's provider-related variables, so switching back and forth cannot mix credentials; `antigravity` and `claude` inherit the daemon environment unchanged.

### Kimi and OpenRouter

Both speak the Anthropic Messages protocol, so Claude Code connects to them directly:

| Profile | Endpoint | Auth variable | Default model |
| --- | --- | --- | --- |
| `kimi` | Kimi Code subscription, `https://api.kimi.ai/coding/` | `KIMI_API_KEY` | `k3` |
| `moonshot` | Moonshot API, `https://api.moonshot.ai/anthropic` | `MOONSHOT_API_KEY` | `kimi-k3[1m]` |
| `openrouter` | OpenRouter, `https://openrouter.ai/api` | `OPENROUTER_API_KEY` | `anthropic/claude-sonnet-4.6` |

Export the key before starting agentHerd, then switch:

```sh
export KIMI_API_KEY="..."          # or OPENROUTER_API_KEY
agentherd stop && agentherd
```

Then `/provider kimi` or `/provider openrouter` (or use the dashboard menu). Profiles are read at startup, so restart after adding one. If you prefer to keep the key in `.agentherd/providers.json`, override the final auth variable instead of adding a new one:

```json
{
  "profiles": {
    "kimi": { "env": { "ANTHROPIC_API_KEY": "..." } },
    "openrouter": { "env": { "ANTHROPIC_AUTH_TOKEN": "sk-or-..." } }
  }
}
```

A file profile extends its built-in namesake: overriding the key or `models.default` keeps the endpoint and the model-tier mapping. The built-ins point Claude Code's background-summary, haiku and sub-agent tiers at the provider's model, because those tiers otherwise request Claude model names the endpoint does not know. To change models, override `models.default` or a role key:

```json
{
  "profiles": {
    "kimi": { "models": { "default": "k3.1-pro" } },
    "openrouter": { "models": { "default": "anthropic/claude-opus-4.6" } }
  }
}
```

OpenRouter's Claude Code compatibility is only guaranteed for Anthropic first-party models; for Kimi, use the direct `kimi` or `moonshot` profile rather than routing Kimi through OpenRouter. If a switch seems not to take effect, check `~/.claude/settings.json`: values in its `env` block override the environment agentHerd passes to `claude`.

Kimi Code authenticates with `ANTHROPIC_API_KEY`, which Claude Code may want to approve once in an interactive session; agentHerd runs headless, so if Kimi requests fail with 401 while you are signed in to Claude, use the `moonshot` profile with a Moonshot platform key (bearer auth, which takes precedence), or start `claude` once with the Kimi variables and approve the key. OpenRouter and Moonshot use `ANTHROPIC_AUTH_TOKEN`, which takes precedence over a saved Claude login.

To switch between two Claude subscriptions, log the second account into its own config directory once (`CLAUDE_CONFIG_DIR=~/.claude-work claude /login`) and add a profile such as `"work": { "label": "Claude (work account)", "env": { "CLAUDE_CONFIG_DIR": "${HOME}/.claude-work" } }`.

Switch with `/provider <name>` in the terminal view or the Provider menu in the dashboard. It takes effect on the next agent run and needs no restart. Profiles are read when the team starts, so run `agentherd stop && agentherd` after editing `providers.json` (the task board survives). Values may use `${VAR}` to read the daemon's environment — export it before `agentherd` starts, or put the value directly in `providers.json`. `models.default` is passed as `--model` for every role, and a role key such as `"researcher"` overrides just that role. A profile is validated when you switch, so a missing `${VAR}` is reported immediately instead of failing a task.

## Where state lives

In `.agentherd/` inside your project (state, daemon info, agent worktrees). It is added to `.git/info/exclude`, so git ignores it. The list of projects for the home page is `~/.agentherd/projects.json`.

Branches: each task works on `task-N`, which is deleted once it is merged into `agentherd`. A task that hit a merge conflict leaves its approved attempt on `task-N-conflict-R`; those are deleted once the task is merged after all. Tasks you or the Lead drop keep their `task-N` branch, so no work is lost.

## Reset

```sh
agentherd stop
rm -rf .agentherd
git worktree prune
git branch -D agentherd
```

Leftover task branches (`task-1`, `task-2`, ...) are not removed by `agentherd stop`, but you don't need to delete them by hand: a run whose `.agentherd/worktrees/_main` is missing (as after the reset above) deletes stale `task-<number>` branches itself, so task numbers restarting at 1 don't pick up old work.
