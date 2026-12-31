# Governor 7.0.0 for Orca

[한국어 안내](README.ko.md) · [Plugin page](https://orca.dev/plugins/probakcha/orca-governor) · [Releases](https://github.com/probakcha/orca-governor/releases)

**What would you like to build?** Open a local project, choose the compass in Orca's right sidebar and describe your goal. Leave **Auto** selected and press **Run Auto**. Governor prepares a plan, chooses an installed agent, model and reasoning level for each step, and tracks the results against the acceptance criteria.

> Export this month’s orders from the mobile dashboard to an Excel file. Keep the visible columns and sort order.

![A sample request and its two-step plan in Governor](assets/en.png)

## Install or update

Use **Settings → Plugins** in Orca Desktop 1.4.328 or later and choose **Governor** by **probakcha**. Existing GitHub installations can upgrade in place.

```sh
orca plugin update probakcha.governor
```

For a new GitHub installation, review the access notice and run the approval command Orca prints only if you agree.

```sh
orca plugin install probakcha/orca-governor@v7.0.0
```

Version 7.0 uses the same Orca permissions as 6.2, including `history:read` for session totals. Reading local session files requires a separate opt-in for each workspace. Review the access shown by Orca when upgrading. Open with `orca plugin open probakcha.governor`. The update preserves workspace preferences, history, account groups and statistics. Regenerate an old preview for current project and account information. There is no automatic replay on upgrade. Governor supports local folders and Git worktrees. SSH, WSL and paired servers are excluded.

## From goal to result

- **Auto** chooses the steps, tools and routing. It pauses for unresolved product questions, sensitive changes, existing edits, conflicts or insufficient evidence of available resources.
- **Plan** previews the scope, acceptance criteria and routing. Use **Revise plan** to change the brief and **Run this plan** to start. Save a Markdown copy of a plan or report at any time.
- **Enhance** expands a request with acceptance criteria. **Undo** restores the original. Import UTF-8 Markdown or plain text up to 6,000 characters with the paperclip.
- **Ask** answers questions about the project without starting implementation. It also works with a selected account group.
- Ctrl or ⌘ with Enter submits the current mode. Switch between English and Korean at the top of the panel.

## Drafts and task history

**Ask**, **Plan** and **Auto** each remember their own text and result. A dot marks a draft in an inactive tab. An unrelated question never takes on the previous plan's scope.

- **New task** starts with a blank editor in the current tab. **Collapse** hides a result until you expand it. Editing a completed request keeps the original in history.
- **History** reopens drafts, answers, plans and run summaries. Stages you explicitly connect appear together. Navigating and reading records costs no model tokens.
- Return from Orca Settings to restore the tab and text for the same workspace and branch. The default temporary copy lives in worker memory for up to 30 minutes of inactivity, across the eight most recent workspace and branch combinations. Open editors keep their text. Stopping the worker clears temporary history.
- To retain records through restarts, choose **History → Temporary · Storage options → Keep across Orca restarts**. The choice applies to this workspace and branch. Switching it off deletes this local copy. Execution records and model analytics have separate storage.
- The panel keeps up to 36 recent stages within about 190 KiB. Older groups expire first. Long results may be shortened. Save important plans and reports as files.
- **Delete → Delete group** removes a group and cancels its pending plan. Running and recoverable work is protected. To include execution records and usage, use **Settings → Clear history**.

![Sample task history and a plan draft linked to a question](assets/tasks-en.png)

## Continue from an answer

For an actionable answer, open **Scope and suggested prompt** to choose up to three findings and edit the suggestion.

1. Choose **Add to Plan** or **Add to Auto** to fill that tab. This sends nothing. Your existing draft stays in history and **Undo** brings it back. Adding the same selection again reopens the edited draft or current plan.
2. Expand **From Ask** to see the original request and selected references. To make an independent request, choose **Detach** and write the scope you want.
3. Choose **View plan** to request a preview or **Run Auto** to let Governor handle preparation and execution. Model usage can start at this point. While another agent is working here you can fill either tab and request plans. Run Auto yourself once the other agent finishes.
4. **Run this plan** rechecks the existing plan without asking the planner again. Changed settings or targets require a fresh request. Read-only questions need separate approval for edits.

A suggestion lasts up to 30 minutes within its original panel, workspace and branch. A new question, a launch or a worker restart can invalidate it. You can still read saved answers. Ask again or detach before continuing. Archived plans and expired suggestions cannot start work automatically.

- **Usage by stage** groups the question, planning and implementation under one goal. Only actual requests count. Missing token measurements stay unknown.

Informational answers, failed requests and reviews with no usable findings do not offer execution. If the review used the installed Governor package, open its source checkout to continue with changes.

## Keep token usage in view

Auto can prepare a local plan for a clearly bounded change to one known file in a clean workspace. This shortcut respects explicit planners, planning excerpts and Quality settings. Implementation prompts omit repeated goals, checks and empty handoffs. Approval and verification still apply.

In **Orca Auto**, questions about the detected tech stack or available checks can show **Checked locally · 0 model calls**. Listing checks does not run them. These answers do not count as model activity.

> Change the button label from Settngs to Settings in src/label.js. Keep other text unchanged.

With Ask excerpts enabled, specify the path, original text and replacement. Governor can confirm a unique top-level display string constant in an allowed JS or TS file and build the proposed plan locally if you keep the suggested scope. It checks file contents and access again before launch. Implementation still uses an agent and can consume tokens. Use **Usage by stage** to see the recorded calls once the agent starts.

Ambiguous labels and extra requirements use the usual Ask flow. An explicitly selected provider takes precedence. For brief explanations and summaries Governor can narrow excerpts to two files and 2,500 characters total. Deep reviews and sensitive requests keep their existing budgets. Provider CLIs can add their own context, so smaller excerpts do not imply a fixed total token count.

In **Settings**, **Tokens ↑** is visible before you enable an option. File excerpts can increase input tokens. Ultra can add work by delegating and Persistent can keep working longer. **Retry ↑** means a failed local check can lead to another AI attempt. Quota filters and agent selection do not carry a token warning.

## Choose Ultra and Persistent separately

Open **Settings → Models, limits & verification → Codex execution**. Both start off for a new installation. Upgrades keep your workspace choices.

**Turning either option on sets the preference to Quality.** The priority selector stays locked as long as one option is on. Turn both off to restore your previous choice, even after a reload. Model pins, exclusions, reserves and separate group allocation rules still apply.

| Option | When Auto considers it |
| --- | --- |
| Ultra | Complex work involving multiple modules or parallel tasks. Codex can delegate to other agents. |
| Persistent | Explicit requests to keep working for a long time. The current step still has acceptance criteria and stop conditions. |

Enable either or both. **Reasoning effort → Auto** selects one effort per launch and keeps simple tasks on ordinary levels. Governor skips automatic selection of the extended modes for high-impact work. To require one, select it under **Reasoning effort**. A pinned effort holds the launch if it loses support or would cross the reserve.

Governor uses the live Orca catalog and requires a supporting Codex model and known quota. Delegation and long-running work can increase usage. The launch limit counts implementation requests sent by Governor. It cannot cap internal delegation or tokens. Ask, planning and analytics use a separate background planner with ordinary reasoning levels.

## How requests and verification shape the plan

- For “Fix the typo, do not deploy”, routing considers the typo while execution keeps the complete request. Governor checks drafts for common conflicts with export scope, formats, numbers, protected files and dependency restrictions. A clear conflict discards the generated draft, shows a local replacement and holds Auto for review. These English and Korean checks are heuristic. Use **Plan** to review important requirements.
- **Settings → Include excerpts in Enhance and planning** starts off. Enabling it lets Enhance, Plan and the planning stage of Auto send excerpts from project guides, related implementations, tests and changed files to the planner. The limits are 2 files and 2,500 characters for brief requests, 4 and 6,000 for typical work, or 7 and 12,000 for complex work. Expand **Planner** for file names and line ranges. Changes to the excerpts invalidate reuse.
- **Plan adjustments** explains what to check next. A file already changed in an earlier step prompts verification before additional edits. A failed local check can trigger one targeted repair using the same criteria. Adjustments stay within the authorized steps and launch budget. Uncertain outcomes and repeated failures stop further attempts.

## Planning with Orca accounts

**Ask, Enhance, Plan and the planning stage of Auto run in the background.** Results appear in the Governor panel without opening a new chat or terminal. Only implementation opens an Orca work chat. Existing chats stay intact.

**Orca Auto** is the default. Ask, Enhance, Plan and the planning stage of Auto compare the Codex, Claude and Antigravity accounts and models available in Orca. Small copy edits favor light models. Complex diagnostics and high-impact changes favor deeper reasoning. The choice accounts for supported effort levels, estimated usage, reserves, excluded agents and the selected project group.

For a single named file with a clear restriction and explicit boundary behavior, Quality targets `medium` from Ask through a single implementation step. Balanced and Economy target `low`. Governor selects among supported levels. Deep reviews, high-impact work, wider changes and retries after failed checks are assessed separately. Explicit implementation model and effort settings still apply.

- Each provider starts with its active account. A group with automatic switching enabled can also authorize a Codex or Claude switch during planning. Antigravity uses its active account only.
- **Settings → Models, limits & verification → Planner** can pin a provider while leaving model and effort automatic. Pinning an execution agent, model or effort does not pin the planner. **Local rules** skips AI planning.
- Auto selection and project groups require known quota. A manually selected provider outside a group can use an active account with unknown quota when **Require known quota** is off.
- The progress line shows the selected model, reasoning effort, elapsed time and current stage from account checks through answer validation. The panel continues waiting on the same job without sending another model request. Expand **Planner** or the source details under an answer for the background status, masked account and routing reason. A successful plan can be reused for up to five minutes while the goal, project snapshot, policy and route match. Ask replies are never reused.
- In Quality, a routine read-only review targets `high` when supported. High-impact work, architecture, cross-module analysis and explicit requests for a deep review can use higher effort.
- The initial wait is two minutes for routine replies and four for long inputs or high reasoning effort. Fresh answer content in the last 45 seconds can extend the same request by at most two minutes. The extension ends after 45 seconds without new text. Heartbeats do not extend it. Project analysis and account checks run separately. You can **Cancel** at any time.
- If a provider prints a terminal result but stays open, Governor allows a short grace period and validates the full response. Partial replies, timeout markers, duplicate completions and tool operations do not qualify as answers.
- If there is no eligible route or no complete reply, Ask shows **No final answer** and the reason. Open the details for prepared files and local status. Planning shows a local draft and holds automatic execution for review. No automatic resend occurs after a request has started.
- A known failure before sending can select one other permitted route. With excerpts, the provider must stay the same. A login switch, cancellation, ambiguous outcome or sent request ends automatic fallback.
- The first timeout excludes that planner model in this workspace for two minutes. Repeats within ten minutes extend the exclusion to four and then six minutes. After that a fading penalty favors comparable alternatives until the next success or one hour after the timeout. Restarts recover the time remaining from the existing local ledger.
- If Ask cannot confirm a reply and another eligible model is available, **Retry with this model** shows the proposed provider, model and effort. The first call may already count. Clicking sends the same question and permitted excerpts once more. The offer expires after five minutes and respects provider pins, exclusions, groups and quota reserves. A change in the request, relevant evidence or settings prevents the retry. The retry uses an active login, skips any further AI check and appears under the original question in usage history.

## Ask about the code

> Review the Governor plugin and suggest improvements.

Governor looks for a project in the current workspace, up to three levels and 64 directories deep. A unique project or a project named in your request takes priority. If there are several plausible targets, select one in the panel.

Expand the review scope below the answer to see how many files Governor examined locally, the lines shared and the number of model calls. Add a location such as `src/worker.ts:100` to focus a question. Ask runs no project code or tests.

Governor filters Git entries for eligible source candidates before applying a 12,000-file limit. Images and excluded paths do not count. Larger lists prioritize named and relevant files. A partial list or a failed inventory is flagged. The excerpt budget is independent of this local file limit. English and Korean questions about security, features, debugging and refactoring can find project code.

For execution, Governor checks up to nine other workspaces in the same project. Exactly nine successfully inspected peers count as complete. Additional peers, a truncated workspace list or an unreadable peer trigger review.

### Reading a review

![Sample export review with cited evidence and open questions](assets/review-en.png)

- **Cross-referenced code** means Governor matched the references to supplied lines and a related caller, definition or additional evidence. Runtime behavior still needs testing.
- **Needs verification** marks uncertain findings. Governor explains counterevidence when a limit appears unreachable. For example, if the observed producer supplies at most six guides and 32 other files, a limit of 38 cannot truncate that input. Other paths remain open.
- Governor drops findings that cite missing, redacted or out-of-range lines. It marks unstructured prose as unverified.

Governor examines up to 32 permitted source candidates plus six guides. Excluded paths make room for the next ranked candidates. A bundled [Babel parser](vendor/babel-parser/README.md) finds JavaScript and TypeScript callers, producers, array bounds, conditions and tests in the local sample. It can miss dynamic dispatch and mutations. Unsupported syntax and other languages use text matching.

The usual review takes one model call. **Quality** can add one focused check for a high-priority uncertainty about data loss, billing or access. This requires fresh evidence in already selected files, a high ordinary reasoning effort on the same active login, a recent quota reading and room for both calls above the reserve. It sends the claim and related lines without repeating the whole question. An unresolved check leaves the first answer available. To limit a review to one call, include **single pass** in the question or set Max launches to one.

For questions about Governor itself, the panel checks the installed version and running state. It can review its own packaged source when you ask about the installed copy or the workspace has no Governor checkout. It excludes unrelated workspace code even when the package cannot be read.

## Model performance

Cache reads and reasoning can overlap with reported totals. Governor shows them separately and accepts an Antigravity total matching input plus output even when the cache read count is larger. Measurement details flag an input at least twice the median and at least 2,000 tokens higher than the previous 5–30 comparable measurements. This does not establish a cache miss or a billable cost.

**Tokens per passing step · linked calls included** divides measured question, planning, execution and retry tokens for one linked group by its verified steps. Partial filters, incomplete measurements and ambiguous runs hide this metric. A passing step alone cannot establish that the entire goal is complete.

Open **Review evidence** under a model to see cross-references, open questions, counterevidence and targeted check usage. Both calls share one goal. Missing usage stays unknown. After five comparable reviews with provider-confirmed model and effort, invalid citations or malformed responses can reduce a route score by up to three points. Model agreement and revisions never count as accuracy ratings.

Expand **Model performance**. It opens on **Governor only** for the past 30 days. Choose today, 7 days, 30 days or all retained records and optionally filter by role or task. Recording starts with v3.0.

![Sample model results and two reasoning levels in a single session](assets/insights-en.png)

- **Models** shows call share by model and effort, known tokens, median time and first-pass checks. Expand a model to inspect plans used, replies reused, recoveries, available cost estimates and efficiency. Bars show frequency of use.
- **Requests** connects Ask, Enhance, planning, implementation and retries. Select the token count or ID under a reply to open its record. Topics and IDs are automatic. You can add a short local name, rate answer accuracy or mark plans as helpful. Press the same rating again to undo it.
- **Analysis** compares models within one project, role, task type and difficulty. It highlights differences only with at least five first checks or ratings for each candidate and a clear gap. User ratings and local checks have separate denominators.
- **Analyze with AI** sends the planner aggregated numbers for the current filters, limited to the 48 most-used combinations. It omits prompts, responses, code, aliases, account and workspace identifiers and other sessions. This optional request can consume quota and is recorded separately. It is excluded from subsequent analysis and adaptive routing. The last matching analysis can be reused from worker memory if the aggregates, settings and route are unchanged.

Expand **Requests** to see retry tokens, time and known estimates within the totals. Each call's **Measurement details** shows how the model and effort were identified and why a route changed. Assigned-only models receive less weight in routing. Mismatched model or effort reports stay out of automatic learning.

**Measurement.** A provider-reported model takes precedence over the requested model. The original route stays visible. Multi-model totals are shown separately and excluded from model recommendations and AI analysis. A route mismatch stays out of automatic learning. Background calls use counters reported by the provider tool. Implementation totals require one local session with a matching workspace, provider, unique dispatch marker and time window. If the title changed or totals are missing, optional local model details can help. Ambiguous matches stay unknown. Cache and reasoning counts can overlap with input or output. Governor avoids adding them twice. Provider-supplied USD estimates are separate from bills and subscription quota changes.

A verified step needs both completion evidence and passing local checks. A self-report or `git diff --check` alone stays separate. Tokens per pass divide implementation tokens in the selection, including failed attempts and retries, by passed steps. Missing usage or incomplete checks leave that metric blank. Unit cost estimates require price coverage for every relevant call. Answer delivery alone never counts as accuracy.

### Check model versions and reasoning effort by session

Open **Model performance → Workspace** and expand a session under **Recent activity**. Orca's `history:read` permission supplies up to 200 recent sessions in the current local workspace. A title may contain part of the first message. Governor uses titles only to match its own launches. Repeated session IDs for the same provider count once. Dates filter by last activity and totals cover each session's lifetime. Closing the section restores **Governor only**.

Choose **Show local model details → Allow in this workspace** to read model identifiers, reasoning levels and usage from matching local Codex, Claude Code and Antigravity session files. This is off by default. Files can contain messages. Governor processes the selected workspace's records locally and never saves or sends the message text from these files. To revoke access, choose **Local model details on → Turn off here**.

After opting in, open or refresh **Governor only** to check completed implementation calls with missing usage. Governor selects candidates by workspace, provider and time. It requires one complete session with a matching launch marker and final receipt for the same run, step and attempt. Additional user turns or incomplete records prevent recovery. **Local run tokens** and reported model details are recorded once for that call. Turning access off stops future lookups. Previously recorded counts remain until the history is cleared.

- **Recorded** shows settings found in the provider's log. If settings changed, the row shows the latest recorded setting and the change count. Expand it to compare per-setting token totals and the initial assignment when available.
- **Assigned by Governor** shows what Governor requested at launch when provider records are unavailable. Missing information stays **Unknown**.
- **Tokens by model** includes only usage that can be attributed to a setting. When a split is unreliable, Governor falls back to the Orca session total. When a complete local total differs from Orca's, details show both and only the local total counts. For Antigravity, the fallback is input plus output, without adding cached input twice.

Missing files and unsupported formats can leave gaps. Reads are bounded to 64 MiB per file, 112 MiB per refresh and about 6.5 seconds. The workspace list stays out of storage, Governor performance totals, AI reports and automatic routing.

**Adaptive routing** uses up to 90 days of similar work in this workspace, project, role, task type and difficulty. With fewer than five qualifying first attempts it uses the usual routing rules. It considers first checks for implementation, actual ratings and delivery for replies, median time and measured token efficiency. Pins, exclusions, account restrictions, reserves and preflight checks still apply. This adjustment runs locally without an additional model call. For questions at the same effort, Governor gives extra weight to a twofold improvement in both median response time and tokens per reply when delivery and available rating and citation evidence are at least as good. This has the least influence in Quality.

The per-workspace ledger retains up to 400 calls or 216 KiB, evicting older requests together. It omits prompt and answer text, code and session titles. Keep private information out of optional local names. Saved plans and execution records retain their existing behavior described below.

## Optional account groups

Governor keeps your current logins by default. Add and authenticate accounts through Orca's **Settings → AI Provider Accounts**. Open **Accounts & usage** to inspect reported Codex, Claude Code and Antigravity logins. The summary shows the tightest current limit. Expand a row for individual windows, reset times and the observation date. Governor excludes duplicate memberships it can identify.

1. Choose **Accounts & usage → Manage accounts → New group**.
2. Select only accounts authorized to process the same project, code and handoff data. Include the active login as well as the alternatives.
3. To opt in, check **Switch accounts automatically** and press **Allow switching & save**. The default strategy is **Auto**.

Groups apply to the project's worktrees, or just the current workspace when there is no project identifier. Governor only switches between approved accounts. Clear the switch option and apply to keep the group without switching. Select **Use current logins** and apply to remove the restriction.

**Account changes affect the entire Orca host.** Governor can select a Codex or Claude login between launches. It checks for other active work on that provider and verifies the selected identity, model and remaining quota before sending work. It pauses if it cannot confirm a switch. The selected login stays active and other chats may use it on their next turn. Antigravity uses the current shared login only. External account changes and Orca's own automatic switching are outside the plugin's control. Use separate hosts for strict organizational isolation.

![Sample account quotas and independent Codex routing options](assets/accounts-en.png)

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

- **Plan remaining fixes** is available after a completed attempt with a concrete local check failure. The new plan targets only the failed checks and preserves completed work. Starting it requires another choice and uses a fresh launch budget. Ambiguous sessions and setup failures do not offer this action.
- **Work records need attention** means Governor has blocked new work. It keeps the original in local plugin storage and verifies a backup. Check Orca for ongoing agents before choosing **Review recovery**. Recovery salvages intact history and metrics, discards pending plans and never resends an interrupted task. If the backup cannot be verified, the original stays in place.

## Access and privacy

Governor is an independent community plugin. Its trusted Node worker runs with the local user's OS permissions. Orca grants `workspace:read`, `agent:read`, `agent:launch`, `history:read` and `storage:own`. It installs no global hooks or proxy. The worker uses the local Orca CLI for discovery, account selection and agent launches. It keeps masked labels and opaque keys for routing and does not store raw account records or sign-in secrets. No developer service or analytics endpoint is involved.

The planner checks that the provider CLI login matches the account selected in Orca. Governor does not read credential files or authentication tokens. AI planning requires a compatible local Codex, Claude or Antigravity CLI. If the account cannot be confirmed, Governor withholds the request. It never retries in a chat when a tool is unavailable or a reply cannot be verified.

The planner runs in a temporary directory outside the workspace. It passes the goal, stack, file names, available checks and excerpts enabled for the current mode through standard input. It restricts tool use, checks for a completed response and cleans up the temporary directory. **Cancel** stops the background request. Work already processed may still count toward usage.

**Code sharing in Ask is on by default.** Turn off **Settings → Include excerpts in Ask** to omit file contents. The first Ask review can send up to seven files and 12,000 excerpt characters total, independently of the planning option. A code review naming one file has an 8,000-character excerpt budget. An eligible Quality check can send one additional prompt of up to 3,600 characters, including at most 1,150 new characters from the same files. These character limits do not measure billed tokens. In a Git repository it samples tracked files. Governor filters hidden paths, symbolic links, generated files, common credential files and lines resembling secrets. Filtering is imperfect. Disable both sharing options for repositories with sharing restrictions.

Opting into local history stores drafts, answers, selected prompts, plans and run summaries in the plugin’s own storage. These may include imported requirements and code quoted in a reply. Continuation tokens and provider session IDs are excluded. Submitting a linked draft includes your original question, edited request, selected titles and file references in the plan and execution request. Line fingerprints stay local. The model usage ledger omits the question text and cited code. Provider and CLI retention policies and charges apply. **Implementation prompts remain in the Orca work chat and may be visible in local process arguments.** Keep secrets out of prompts.

**Settings → Clear history** deletes task history and its storage choice on every branch of this workspace, Governor's saved plan, run history, recovery backups, usage ledger, ratings, local names and statistics for the current workspace. It preserves account groups, preferences including local model access, existing Orca chats, provider session files and exports.

## Development

Orca loads the TypeScript worker and HTML panel directly. The MIT-licensed Babel parser is bundled in [vendor/babel-parser](vendor/babel-parser/README.md). No package installation or language server is required at runtime. Use the matching Orca CLI and Node 22.18 or later. For the optional UI and type checks, install local development tools with `npm install --no-save --no-package-lock typescript@5.9 @types/node@22 jsdom@26`.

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
