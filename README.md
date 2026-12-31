# Governor 2.1 for Orca

[한국어 안내](README.ko.md) · [Plugin page](https://orca.dev/plugins/probakcha/orca-governor) · [Releases](https://github.com/probakcha/orca-governor/releases)

**What would you like to build?** Open a local project, choose the compass in Orca's right sidebar and describe your goal. Leave **Auto** selected and press **Run**. Governor prepares a plan, chooses an installed agent, model and reasoning level for each step, and tracks the results against the acceptance criteria.

> Export this month’s orders from the mobile dashboard to an Excel file. Keep the visible columns and sort order.

![A sample request and its two-step plan in Governor](assets/en.png)

## Install or update

Use **Settings → Plugins** in Orca Desktop 1.4.328 or later and choose **Governor** by **probakcha**. Existing GitHub installations can upgrade in place.

```sh
orca plugin update probakcha.governor
```

For a new GitHub installation, review the access notice and run the approval command Orca prints only if you agree.

```sh
orca plugin install probakcha/orca-governor@v2.1.0
```

Open with `orca plugin open probakcha.governor`. The update preserves workspace preferences, history, account groups and statistics. Regenerate an old preview for current project and account information. There is no automatic replay on upgrade. Governor supports local folders and Git worktrees. SSH, WSL and paired servers are excluded.

## From goal to result

- **Auto** chooses the steps, tools and routing. It pauses for unresolved product questions, sensitive changes, existing edits, conflicts or insufficient evidence of available resources.
- **Plan** previews the scope, acceptance criteria and routing. Use **Revise plan** to change the brief and **Run plan** to start. Save a Markdown copy of a plan or report at any time.
- **Enhance** expands a request with acceptance criteria. **Undo** restores the original. Import UTF-8 Markdown or plain text up to 6,000 characters with the paperclip.
- **Ask** answers without starting implementation. It needs a signed-in planner CLI. The button is hidden for projects restricted to a group because a system CLI may use an unrelated login.
- Ctrl or ⌘ with Enter submits the current mode. Switch between English and Korean at the top of the panel.

## Ask about the code

> Review the Governor plugin and suggest improvements.

Governor looks for a project in the current workspace, up to three levels and 64 directories deep. A unique project or a project named in your request takes priority. If there are several plausible targets, select one in the panel.

Expand **Source files** below an answer to see the sampled line ranges and detected test and build commands. Ask leaves the project unchanged and runs no project checks. Review suggestions against the cited files. Include a location such as `src/worker.ts:100` to focus the review.

For questions about Governor itself, the panel checks the installed version and running state. It can review its own packaged source when you ask about the installed copy or the workspace has no Governor checkout. It excludes unrelated workspace code even when the package cannot be read.

## Optional account groups

Governor keeps your current logins by default. Add and authenticate accounts through Orca's **Settings → AI Provider Accounts**. Open **Accounts & usage** to inspect reported Codex, Claude Code and Antigravity logins. The summary shows the tightest current limit. Expand a row for individual windows, reset times and the observation date. Governor excludes duplicate memberships it can identify.

1. Choose **Accounts & usage → Manage accounts → New group**.
2. Select only accounts authorized to process the same project, code and handoff data. Include the active login as well as the alternatives.
3. To opt in, check **Switch accounts automatically** and press **Allow switching & save**. The default strategy is **Auto**.

Groups apply to the project's worktrees, or just the current workspace when there is no project identifier. Governor only switches between approved accounts. Clear the switch option and apply to keep the group without switching. Select **Use current logins** and apply to remove the restriction.

**Account changes affect the entire Orca host.** Governor can select a Codex or Claude login between launches. It checks for other active work on that provider and verifies the selected identity, model and remaining quota before sending work. It pauses if it cannot confirm a switch. The selected login stays active and other chats may use it on their next turn. Antigravity uses the current shared login only. External account changes and Orca's own automatic switching are outside the plugin's control. Use separate hosts for strict organizational isolation.

![Sample account dashboard and saved progress during handoff](assets/accounts-en.png)

<details>
<summary>Routing strategies and reserves</summary>

| Strategy | Preference |
| --- | --- |
| Auto | Fit the expected workload, weigh headroom and reset time, and minimize account changes. |
| Economy | Prefer the nearest limiting reset with enough headroom. |
| Balance | Prefer the most remaining quota. |
| Performance | Weigh available capacity, model characteristics and historical duration. |
| Priority | Follow the account order. Use the arrow to move a member up. |
| Protect reserves | Give higher priority to accounts with less protected capacity. |
| Custom | Apply ordered tie breakers for reset, weekly reset, short windows, remaining allowance, current login or account order. |

Governor keeps the current account across related steps when it has enough capacity. It reserves 10% by default and uses the higher of the shared and per-account floors. The reserve controls new launches and cannot cap a turn already running. The default budget is three implementation launches including retries and handoffs. Planning calls consume separate usage.

</details>

## How decisions are made

**Forecasts are estimates.** A new route starts with a complexity allowance of 1–8 percentage points. After three qualifying observations for a task kind, provider, model, effort, account and window type, Governor uses the upper quartile of up to 12 recent observations. It discards resets, stale readings, account changes and detected overlapping work. Provider lag or unobserved activity on other machines can affect readings. Local verification history and task duration influence future routing. Model family heuristics are estimates of suitability.

**Verification** separates agent claims from independent results. Agents are asked to run relevant checks. The default Git check looks for whitespace errors on tracked changes. A self-report alone never earns a verified pass. In a trusted workspace, enable **Settings → Allow automatic test selection and execution here** once to let Governor choose an available Orca, npm, Cargo, Go, pytest or Node suite. This runs local project code. Alternatively, choose a specific check for review. **Reproduce first** skips implementation when a selected bug reproducer already passes.

**Scheduling** serializes writes in each workspace. Separate local workspaces can progress independently. Governor checks for overlapping paths in related worktrees and accounts for other Governor jobs when estimating available quota. File overlap cannot detect every design conflict.

## Recovery

- **Saved progress** shows the Git revision, changed paths and the next step. Agents receive the original goal, decisions, bounded verification evidence and remaining work. A checkpoint does not copy files or create a commit.
- **Continue** starts at an unsent step after checking the Git state, branch, conflicts, permissions and available quota. **Reconnect** resumes observation of an existing confirmed chat without opening a duplicate.
- A failed step gets at most one alternative attempt after review of the failure and budget. A quota handoff requires an ended step with a matching limit report, an exhausted account confirmed by Orca, switching permission and remaining budget. Sensitive runs do not automatically hand off on failure. A missing launch acknowledgment or fallback to a terminal requires inspection in Orca.
- Repeated failed tools or 15 minutes without visible progress hold the queue. **Stop queue** stops tracking and further dispatches. Stop the live turn in its Orca chat.

## Access and privacy

Governor is an independent community plugin. Its trusted Node worker runs with the local user's OS permissions. Orca grants `workspace:read`, `agent:read`, `agent:launch` and `storage:own`. It installs no global hooks or proxy. The worker uses the local Orca CLI for discovery, account selection and agent launches. It keeps masked labels and opaque keys for routing and does not store raw account records or sign-in secrets. No developer service or analytics endpoint is involved.

Without a group, planning can use a system `codex`, `claude` or `agy` executable with its own login and default model. It receives your goal, stack, file names and check options. With a group, Governor prepares a local draft and the authorized coding agent examines the project and chooses the implementation.

**Code sharing in Ask is on by default.** Turn off **Settings → Include relevant code and documents in Ask** to omit file contents. Only Ask can send excerpts through standard input, up to seven files and 12,000 characters total. In a Git repository it samples tracked files. Governor filters hidden paths, symbolic links, generated files, common credential files and lines resembling secrets. Filtering is imperfect. Disable excerpts before asking about a repository with sharing restrictions.

Governor keeps Ask replies and excerpts out of its saved plans and history. The planner CLI and provider can retain their own records. Calls may consume quota or incur charges. Execution agent command arguments may be visible to other local processes. Keep secrets out of prompts.

**Settings → Clear history** deletes Governor's saved plan, run history and statistics for the current workspace. It preserves account groups, preferences, existing Orca chats and exported files.

## Development

Orca loads the TypeScript worker and HTML panel directly. There are no third-party runtime dependencies. Use the matching Orca CLI and Node 22.18 or later. For the optional UI and type checks, install local development tools with `npm install --no-save --no-package-lock typescript@5.9 @types/node@22 jsdom@26`.

```sh
orca plugin types .
orca plugin validate .
orca plugin check .
orca plugin test .
npx tsc -p .
node tests/panel.mjs
```

Tests use mock launch receipts, simulated account changes, the Orca test host, disposable Git projects and real passing and failing Node tests. They make no paid model calls and never switch a real login. Unload the development folder before installing a release.

[MIT license](LICENSE) · [Report a problem](https://github.com/probakcha/orca-governor/issues)
