# Governor for Orca

[한국어 안내](README.ko.md) · [Plugin directory](https://orca.dev/plugins/probakcha/orca-governor) · [Releases](https://github.com/probakcha/orca-governor/releases)

Describe the result you want. Governor helps clarify the request, picks an installed agent, model and reasoning level, and tracks the work against acceptance checks. It runs in the right sidebar of Orca Desktop. English and Korean are built in.

![Governor showing the goal and the resulting plan side by side, with sample data](assets/en.png)

## Install

Use **Settings → Plugins** in Orca Desktop 1.4.328 or later. Find **Governor** by **probakcha** in the community directory. You can also install directly from GitHub.

```sh
orca plugin install probakcha/orca-governor@v1.0.0
```

Review the full access notice. If you agree, run the exact approval command printed by Orca. Open the compass in the right sidebar or run `orca plugin open probakcha.governor`. For source changes, remove any development copy before installing a release.

## Try a plan

Open a local project, select **Plan**, and enter a goal such as “Let me export the selected orders to an Excel workbook. Keep the visible columns and sort order.” You can also import a UTF-8 `.md` or `.txt` brief up to 6,000 characters. Choose **Plan** to preview. Review the proposed checks, clarify scope or revise the plan, then choose **Run plan** when ready. Use **Save** to keep the plan as Markdown. Only start work in projects you trust.

| Control | Behavior |
| --- | --- |
| **Enhance** | Expand a goal into a brief with acceptance criteria. Undo restores the original. Reusing an unchanged draft within five minutes avoids another planning call when context is unchanged. |
| **Ask** | Send a question to an eligible planning CLI. No implementation job starts. |
| **Plan** | Draft ordered steps, group related edits, flag overlap and explain routing choices. The plan stays editable until execution. |
| **Auto** | Run a clear, eligible plan. Pause for unresolved product questions, risky changes, existing edits, unverified conditions or explicit test approval. |
| **Settings** | Choose Economy, Balanced or Quality. Set a quota reserve, launch limit, verification command or model override. Exclude providers by unchecking them. |
| **Stop queue** | Stop tracking and prevent future steps. Stop a running turn directly in the agent's Orca chat. |

## How it works

- **Discovery.** The worker uses the installed Orca CLI's `agent installed`, `agent models` and `account list` results. It considers only detected providers. The model picker uses reported IDs and efforts. A missing catalog can use provider defaults only after review. Login, plan and per-model entitlements can still affect launch. Local folders and Git worktrees are supported. SSH, WSL and paired-server workspaces are excluded.
- **Planning.** Auto looks for a system `codex`, `claude` or `agy` executable with a usable quota reading. An Orca-managed installation alone may not expose a separate planner executable. Planner commands run in an empty temporary folder, using Codex read-only execution, Claude with tools disabled, or Antigravity plan mode. They use their own configured login and default model, which may differ from Orca. Select **Local rules** to draft without an AI request. If an automatic plan cannot be generated, a local draft requires review. Ask needs a working planner.
- **Routing.** A deterministic score combines the type of work, estimated impact, model-family heuristics, available effort levels and remaining quota. Past local check outcomes contribute after three comparable runs. The score is a preference, not a benchmark. Defaults reserve 10% of known usage windows and allow three implementation launches, including retries. The tightest current usage window wins. An unavailable reading stays unknown. Planning calls count toward your provider's usage separately. A reserve prevents new launches and cannot stop a turn already spending tokens.
- **Scheduling.** One writer runs at a time per workspace. The plugin groups steps with shared target files and honors the launch limit. Other local workspaces can proceed independently. Existing agents, changed paths in peer worktrees, in-flight file claims and stale plans can block new work. File overlap is a heuristic and cannot prove semantic independence. Re-plan after resolving a conflict.
- **Tracking.** Governor starts a new structured chat using `orca agent launch`, then reads only that job's responses. The prompt requests a bounded report tied to the run and step. An unconfirmed launch, fallback to a terminal or missing completion record requires inspection in Orca. There is no automatic replay. On restart a previously active job requires review before more work. Fifteen minutes without visible progress or repeated failed tools holds the queue. A failed check can trigger at most one retry per step using a different route, subject to risk and budget.
- **Verification.** Git worktrees default to a whitespace check on tracked, staged and unstaged changes. Other folders default to report review. Choose a detected test command in Settings for independent verification. Available presets include Node, npm, Cargo, Go, pytest and Orca plugin tests. The optional **Reproduce first** setting runs the selected suite before editing and skips the coding agent if it is already green. Use it for a known failing reproducer. A passing suite alone does not establish that a new feature exists. Agent claims are kept separate from local results. Save a report to review both.

## Access and privacy

This is an independent community plugin with a **trusted Node worker**. It runs with the same OS permissions as the local user. Its Orca grants are `workspace:read`, `agent:read`, `agent:launch` and `storage:own`. It contributes one panel and a status item for active goals. It never adds global hooks or changes other agents' settings.

Opening the panel queries Orca for workspaces and provider availability. Discovery may cause Orca to refresh providers. The project summary uses file names, recognized package dependencies and Git metadata. The planner receives the submitted goal, technology names, relevant file names and check options. It does not automatically receive source file bodies. A launched coding agent has its normal project permissions and can read files and use tools. Its calls and planning calls can cost tokens or money. Follow your provider's data rules. Keep secrets out of prompts. Command-line arguments may be visible to local processes.

The worker launches local processes directly without a shell. Only select project checks you trust, as tests can execute repository code. Plans, original prompts, status, short result excerpts and recent verification statistics are in Orca's local plugin storage. **Settings → Clear local history** removes the current workspace's Governor history. It leaves Orca chats, provider records, project files, saved reports and user preferences intact. No separate analytics, tracking service, developer API key or paid feature unlock is included.

## Development

The runtime has no third-party package dependencies. Orca loads the TypeScript worker and HTML panel directly. Use Node 22+ and the matching Orca CLI.

```sh
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
orca plugin inspect .
```

Tests use simulated launch receipts, a mock plugin host and disposable local projects. They include real Git checks and passing and failing Node tests. No live agent is launched by the tests. For type checking, use TypeScript 5.9 and `@types/node` 22 with `tsc -p .`. Local development files and generated typings are ignored by Git.

[MIT license](LICENSE) · [Report a problem](https://github.com/probakcha/orca-governor/issues)
