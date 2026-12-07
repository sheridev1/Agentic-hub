# Agent Hub

Chat with Claude Code agents from your phone. Each chat is a real Claude Code session on this machine (Claude Agent SDK) running in your repo with your CLAUDE.md, `.claude/agents`, skills and MCP servers. It can read Jira, edit code, commit, open PRs and query databases. You approve risky steps from your phone.

## Setup

```bash
npm install
cp .env.example .env      # set APP_PASSWORD; ANTHROPIC_API_KEY is optional (see Auth)
npm run build
npm start                 # http://127.0.0.1:3456
```

Development: `npm run dev` (API with auto-restart) plus `npm run web` (Vite UI on :5173, proxies `/api`).

### Reach it from your phone

The server listens on `127.0.0.1` only. Never expose it to the internet: anyone who gets in can run shell commands on this machine. Use Tailscale (free):

1. Install Tailscale on this machine and your phone, signed in to the same account.
2. On this machine, run `tailscale serve --bg 3456`. It prints `https://<machine>.<tailnet>.ts.net`.
3. Open that URL on your phone and sign in with `APP_PASSWORD`.
4. Install it: **iPhone**: Share → Add to Home Screen, then open it from the home screen. **Android**: menu → Install app.
5. In the app's ⋮ menu, tap **Enable notifications**, then **Send test notification**.

Keep the machine awake: Windows Settings → Power → never sleep when plugged in.

### Start when you open the laptop
`npm run autostart` installs a Windows scheduled task named **Agent Hub**. It runs `scripts/on-open.ps1` whenever you open the laptop: when you sign in, when you unlock it, and when it wakes from sleep. The script:
- starts **Agent Hub** (`scripts/start-server.cmd`, a minimized window that restarts the server within 10 s if it stops), unless it's already running;
- starts **`cswap auto`** (`scripts/start-cswap.cmd`), which moves Claude Code to another of your accounts when the active one nears its rate limit, unless cswap is already running or isn't installed;
- tells the Brain you're here, so the first open of a new day starts your day (see One Brain).

Close a window to stop that program until you next open the laptop. `npm run autostart:off` removes the task. Tailscale's `serve --bg` setting already survives reboots.

### Auth

| | No `ANTHROPIC_API_KEY` | With `ANTHROPIC_API_KEY` |
|---|---|---|
| Billing | Your Claude plan, through the Claude Code login on this machine | Per token on the API key |
| claude.ai connectors (Atlassian/Jira) | Should load, as in your terminal | **Disabled.** Add a Jira MCP server to Claude Code instead |
| Anthropic guidance | The Agent SDK docs ask SDK-built apps to use API keys, not claude.ai logins. For subscription use from a phone, the officially supported route is Claude Code **Remote Control** | Documented path |

Session info (chat ⋮ menu → Session info) shows which auth a chat used and which MCP servers connected.

## Using it

- **Home**: quick actions (one tap starts a chat, set in `config.json`) or a new chat with repo, model, permission mode and worktree.
- **Chat**: messaging-app layout. Tool calls fold into a "N steps" row; tap it to see each command and its output. Text and up to 4 photos per message, plus voice dictation. Enter sends, Shift+Enter adds a new line. Change the model or permission mode at any time. Stop interrupts the current turn. Messages sent while the agent is working are queued.
- **Approvals**: allow, always allow or deny cards appear in the chat and in the inbox (header icon). Answer the agent's questions and approve plans there too. Each one sends a push notification.
- **Changes**: the chat toolbar's diff button shows the branch, commits ahead of base, working-tree status and the patch.
- **Fork**: copies the conversation into a new chat that shares the same folder.
- **Audit log**: every tool call, plus each blocked, asked or approved decision.

### One Brain
One agent decides; the others only fetch, check or build. Turn it on with the toggle on the **Today** card on Home.

**When the day starts.** Not at a clock time. A new day starts the first time you show up on a new date after a break of `brain.newDayAfterHours` (3 h): opening the laptop (always), Agent Hub starting, or you opening the app. **Start my day** or ⟳ on the Today card runs it by hand. Working past midnight without a break stays the same day.

**The start of day:**
1. **Readers fetch facts.**
   - Code readers, read straight from the source:
     - git: worktrees with uncommitted or unpushed work.
     - Bitbucket: your PRs, unresolved comment threads, pipelines, previews, and reviews asked of you.
     - Google: Chat DMs and @mentions, and today's meetings.
     - Yesterday's notebook: unfinished tasks, unsent drafts, promises, and the wrap-up.
   - A Jira reader agent: your open tickets and recent changes, through the Atlassian connector.
2. **The Verifier** (Sonnet) re-checks every fact that an agent or the notebook wrote, at its source. Each fact is marked verified, stale, wrong or unverified. Code-read facts are verified at the moment they're read.
3. **The Brain** (Opus) gets only the verified facts as truth. It drafts the day, which is pushed to you as "Start of day ready":
   - leftovers
   - the top 3, with the reason and a time estimate
   - what needs you
   - extras
   - risks
   - the tasks it proposes

**During the day:**
- Builders (Opus) start only when you tap **Go**. They work one task at a time, each in its own worktree; review fixes go on the PR's branch. They verify before every commit and never push. A Checker (Sonnet) then reviews each result against the task's acceptance criteria.
- The PR and pipeline watchers report to the Brain instead of their own chats, so you hear one voice.
- **Wrap up** writes what's done, in progress or blocked, and your promises. That becomes tomorrow's leftovers. If you skip it, the next day writes it first.

**Nothing is posted unless you ask.** Brain-family agents can't push, comment, open PRs, change Jira or send messages; the server blocks that in code. The Brain drafts those instead. You review each draft in **Needs you** and tap Send, and the server then posts exactly that text to exactly that target and logs it in the Audit log. Supported drafts:
- a Bitbucket reply or comment
- a new PR
- a push of a finished task
- a Google Chat DM
- a note for you to copy

The one standing exception is the pipeline watcher's auto-resume, which you asked for earlier.

**Screens:**
- **Home → Today:** the plan, with a verified badge and link on each line, the Now / Next / Waiting board, and Go.
- **Needs you** (inbox icon): drafts with Send, Edit and Discard; tasks waiting for Go; builders' questions.
- **Team** (⋮ menu): each reader's status, the Verifier's counts, the Brain's board and decisions, builders and checkers with links to their chats, and every fact with how it was checked.
- **Brain chat** (pinned): every update the Brain gets, and its replies. Type there to steer it ("do FM-8081 first").

**More from the Brain:**
- **Standup:** every start of day drafts your standup update (Yesterday / Today / Blockers, from verified facts). In Needs you, tap **Post**. The first time, paste the Google Chat space link or an email; later posts go there after a confirm. You can also **Copy** or **Edit** it first.
- **Ready to merge:** when a PR has a green pipeline and a reviewer approved it or wrote that it's OK to merge, it shows under Ready to merge on Today and you get one push. You merge it yourself.
- **Preview checks:** when a PR's pipeline passes and its preview is up, a QA agent (Sonnet, read-only) opens the preview in a browser and checks it against the Jira ticket before the QA team does. It uses only test accounts documented in the repo. Results show on Today and go to the Brain. Limit: `brain.previewChecks.maxPerDay` (4); never twice for the same pipeline.
- **Time check:** your `#time` commit tags are already logged by Jira smart commits, so the Brain never drafts those. At wrap-up it drafts a worklog only for a ticket you worked on today that has no time logged. **Log time** posts it as you, which needs `JIRA_EMAIL` and `JIRA_API_TOKEN` in `.env` (an Atlassian API token for Jira). The shared Atlassian connector would log it under whoever it's signed in as.
- **Lessons:** when you drop a task, discard or edit a draft (with an optional "why"), or correct the Brain in chat, it writes a short rule and follows it on later days. Team → Lessons lists them; tap × to forget one.
- **Learner:** when a mistake gets past us, a learner agent (Opus, read-only) works out what should have caught it and writes a lesson. It learns from four sources: a reviewer's comment on one of your PRs (from the PR watcher), a failed check of a builder's work, a failed preview check, and mistakes the Brain hears about (a QA FAIL on Jira, you rejecting a builder's work). It reads the code first, skips praise, questions and taste, and reinforces an existing lesson rather than adding a duplicate. Builders get the lessons in their instructions. The checker checks every diff against them, and a diff that repeats one fails the check. Team → Lessons → Reviews shows each lesson with its source, how often it came up and how often it was caught before a PR. **Learn from past reviews** runs it over your PRs from the last 30 days. The lessons are also written to `data/review-lessons.md` for reviews outside Agent Hub. Set `brain.learn: false` to turn it off.
- **Worktree clean-up:** the start of day lists worktrees that hold nothing of yours (no changed or new files, no unpushed commits): ones already merged into develop, and folders whose files were deleted. In Needs you, tick them and tap **Remove**. Folders are deleted; branches stay.
- **PPL day log:** the Brain drafts your PPL start-of-day plan with the start of day, and your end-of-day log (one line per ticket, verified facts only) at wrap-up. Tap **Post to PPL** in Needs you. It goes through your `ppl-mcp` connector (`ppl.path` and `ppl.location` in `config.json`).
- **PPL sign-in:** PPL has no refresh token, so its sign-in expires. Agent Hub checks it at each start of day. When it has expired, Needs you shows a PPL card: enter your PPL email, tap **Email me a code**, and type the code. The new sign-in is saved to `~/.ppl-mcp/token.json` and works at once in Agent Hub and Claude Code, without re-registering or restarting. From a terminal: `node <path>/ppl-mcp/index.js login`.
- **Database:** the Brain and builders can read your postgres MCP databases (`staging`, `postgres_*`): one `SELECT`/`WITH`/`EXPLAIN` per query, never a write or a second statement. Production databases (names with `prod`) ask you first on your phone. For a data change, the Brain looks up the real ids and hands you finished SQL to run yourself.
- **Only my tickets:** before the Brain can propose new ticket work, Agent Hub asks Jira who the ticket is assigned to (with `JIRA_API_TOKEN`) and looks for remote branches or develop commits that already mention it. Someone else's ticket, or one with work already, is refused with the reason, unless you asked for that exact ticket. Review fixes on your own PRs aren't affected.
- **Lessons in your own reviews:** `~/.claude/agents/ai-developer.md` (self-review step) and `~/.claude/CLAUDE.md` point at `data/review-lessons.md`, so `/code-review` and your ai-developer agent check the learner's lessons too.
- **Logins:** Team → Logins checks each sign-in (Bitbucket API token and Git login, Jira token, Google, PPL) and shows the fix for any that fails. Bitbucket errors name the scopes a token is missing.
- **Token use:** Team → Token use reads Claude Code's own session logs (`~/.claude/projects`) and shows real token counts for the One Brain flow by role against manual sessions, for 7, 14 or 30 days, with per-ticket medians.
- **Fast builders:** builders don't run `npm ci`. Each new worktree gets `node_modules` as a link to a shared install in `~/agent-worktrees/_deps/<lock hash>`. There is one install per `package-lock.json`, and the one for `origin/develop` is installed ahead of time in the background. It's separate from your own checkout, so your dev server is never touched. `npm install` inside a linked worktree is blocked, so nobody changes the shared copy, and removing a worktree removes only the link. Builders get 120 minutes per turn (the checker 60), and their local commits don't ask on your phone. Pushing still goes through a draft.
- **Stop:** a running builder can be stopped from Today or Team. Its worktree stays and nothing is pushed. If Agent Hub restarts mid-task, the task starts again once, because you already approved it.

Builders run in **Auto (classifier)** permission mode: safe commands run without asking you. The hard blocks still apply first: no push, no posting, no destructive git.

**Google reader setup (once).** Your Google sign-in currently lets Agent Hub only send Chat messages. To give it read access:
1. In the Google Cloud project of your Chat app, enable the **Google Calendar API**.
2. Run `node mcp/gchat.js auth` and approve the new read permissions.

Until then, Team shows Google as not connected.

Config: `brain: { repo, models: { brain, builder, verifier, checker, reader }, newDayAfterHours, jira, jiraSite, google, maxTasksPerDay, eventDelaySeconds }`. The day's notebook lives in `data/brain/day-<date>.json`.

### PR watcher
The **PR watcher** card under Watchers on Home turns on a dedicated **PR Watch** chat that keeps an eye on your open Bitbucket pull requests:
- Every `prWatch.intervalMinutes` the server checks your open PRs over the Bitbucket API (no model tokens). It looks for new comments and replies from other people, approvals, change requests and withdrawn reviews, and PRs that were merged or declined.
- When something is new, it posts it into the PR Watch chat. The agent writes a short digest (who wants what, and whether you need to fix, reply or do nothing), and the digest arrives as a push notification titled **PR update**. Nothing changes, nothing is sent.
- When you turn it on, the first message is an overview of every open PR with its reviews and comments.
- Reply in the chat to ask about a comment or have it draft a reply. It won't change code or post anything unless you ask. Fixes happen in a separate worktree of the PR branch.
- Pause it with the toggle (on Home or at the top of the chat), or tap ⟳ to check now. Deleting the chat turns the watcher off.

Config: `prWatch: { repo, intervalMinutes, roles: ["author"] (add "reviewer" for PRs you review), model }`.

### Pipeline watcher
Every PR pipeline deploys its preview through the shared `v5-preview` environment. When two deploy at once, Bitbucket halts the later one, and it stays halted until someone presses **Resume**, even after the environment is free again. The **Pipeline watcher** card turns on a **Pipeline Watch** chat that handles this for your open PRs:
- Every `pipelineWatch.intervalMinutes` it reads each PR's latest pipeline and checks its preview link (`https://<ticket>.preview.fams.dev`). No model tokens are used.
- A pipeline halted by another deployment is resumed as soon as that environment's lock is open again. It calls the same endpoint as Bitbucket's own Resume button (`…/steps/<step>/start_step`). Only one pipeline is resumed per environment per check, and each pipeline gets at most 3 tries. Every resume is written to the audit log. If Bitbucket ever removes that endpoint, the watcher re-runs the PR's pipeline and stops the halted one instead. Pipelines halted for other reasons (quota, permissions) are reported, not resumed.
- You get a push titled **Pipeline update** when a pipeline is resumed, fails, passes, or looks stuck, and when a preview link goes live or goes down (previews expire after a day).
- It needs an API token with Pipelines access (see below). Without one, it still reports passes, failures and previews. A pipeline running longer than `stuckMinutes` is flagged as probably halted so you can resume it yourself.

Config: `pipelineWatch: { repo, intervalMinutes, roles, model, autoResume, previewUrl ("…{ticket}…"), ticketPattern, stuckMinutes }`.

### Bitbucket access
Agent Hub uses your existing Bitbucket login: the bitbucket.org token in Git Credential Manager, the same one Claude Code's `ai-developer` and `branch-pr-creator` agents use. Nothing new to set up. If it's missing, run `git ls-remote https://bitbucket.org/fams-main/web-app.git` once in a terminal to sign in. That login can read and write pull requests but **not Pipelines**, so the pipeline watcher can't resume anything with it alone. To give it Pipelines access:
1. Go to id.atlassian.com → Security → API tokens → **Create API token with scopes**, and choose **Bitbucket**.
2. Pick the scopes `read:pipeline:bitbucket` and `write:pipeline:bitbucket`. Add `read:pullrequest:bitbucket`, `read:repository:bitbucket` and `read:user:bitbucket` if you want everything to use the token.
3. Put your Atlassian email in `BITBUCKET_EMAIL` and the token in `BITBUCKET_API_TOKEN` in `.env`, then restart Agent Hub.

The token is tried first. Any request it isn't allowed to make falls back to the Git Credential Manager login, so a pipelines-only token is enough.

- `npm run prwatch:check` confirms the login, lists your open PRs and says whether Pipelines access works.
- Agents call the API through `node server/bitbucket.js GET <path>` (for example `GET repositories/fams-main/web-app/pullrequests/123/comments`) (they're told this in their system prompt). The helper signs each request, so the token never shows up in a chat or transcript. GETs run without asking; `POST`/`PUT`/`DELETE` (comment, approve, update a PR) need your tap. So do `git credential fill` and direct `curl` calls to api.bitbucket.org.

### Permission modes
- **Ask me**: Claude Code's normal prompts reach your phone.
- **Auto-accept edits**: file edits run without asking.
- **Auto (classifier)**: a model approves routine calls and asks when unsure.
- **Plan / read-only**: no changes until you approve the plan.

"Bypass permissions" is deliberately not offered.

### Worktrees
With "Isolated git worktree" on, the chat gets `~/agent-worktrees/<repo>-<id>` on a new branch `agent/<id>` from `origin/<baseBranch>`. Parallel chats can't overwrite each other or your own checkout. Deleting the chat removes the folder (and asks first if there are uncommitted changes) but keeps the branch and its commits. Worktrees have no `node_modules`, so lint and tests there need an `npm install` first.

## Safety rails (`config.json` → `rules`)

A PreToolUse hook checks every tool call, including subagents' calls, in every mode:
- **deny**: force, mirror or delete pushes; `git reset --hard`; `git clean -f`; `rm -rf` of `/`, `~`, `.` or a drive root.
- **allowedTools**: everyday commands (git read/fetch/checkout/merge/rebase/add, npm install/test/run, eslint, jest, node, ls, grep…) run without a card in every mode. Add `"Bash"` to allow every shell command.
- **ask** (always needs your tap, even in auto modes): `git push/commit`, `git branch -D`, `git checkout -B`, Bitbucket writes and direct token/API access, any MCP tool with `prod` in its name, and MCP write tools (create, edit, transition, comment, worklog…).
- **pre-commit gate**: `git commit` is blocked if code (not `.md`/tests) was edited after the chat's last `verify` skill run. The agent is told to run `/verify`, fix, and commit again (same rule as the CLI; it works even with `--no-verify`).

These rules are guardrails, not a sandbox. An agent that's determined to get around a regex can. The other protections:
- Tailscale and the password keep strangers out.
- Approval prompts gate risky actions.
- `maxTurnMinutes` (auto-stop).
- `idleMinutes` (idle sessions are shut down and resumed on the next message).
- Login is rate-limited (5 tries per 15 minutes).
- Cookies are HttpOnly and SameSite=Strict.
- Every write request must carry an `x-agent-hub` header.

## Config (`config.json`)

- `repos`: `{ name, path, remote, baseBranch }`
- `models`: the model picker list (`value` is the model ID)
- `defaults`: model, permission mode and worktree preselected for new chats
- `quickActions`: `{ label, icon, prompt, model?, permissionMode?, worktree?, repo? }`. Prompts can be slash commands such as `/sheriAgent`.
- `schedules`: `{ "action": "<quickAction label>", "at": ["10:00", "15:00"], "days": [1,2,3,4,5] }` (local time; days 0 = Sunday)
- `rules`, `limits`: see above
- `prWatch`, `pipelineWatch`: see PR watcher and Pipeline watcher above

## Google Chat DMs as you (`mcp/gchat.js`)

A small MCP server with two tools:
- `find_person` looks up a name in the company Google directory and returns the email.
- `send_direct_message` sends a Chat DM as you. Chat shows a "via <app name>" label on it.

It's registered at user scope, so terminal Claude Code, `/sheriAgent` and Agent Hub all get it. Sends match the "ask" rule, so you approve each one.

One-time setup:
1. Google Cloud project: enable **Google Chat API** and **People API**.
2. OAuth consent screen, user type **Internal**.
3. **Chat API → Configuration**: app name, avatar URL and description. Leave interactive features off.
4. **Credentials → OAuth client ID → Desktop app**. Save the JSON as `~/.gchat-mcp/client_secret.json`.
5. Sign in: `node mcp/gchat.js auth`. The token is saved to `~/.gchat-mcp/token.json`.
6. Register: `claude mcp add gchat -s user -- node <path>/agent-hub/mcp/gchat.js`

## Layout

```
server/index.js    Express API, auth, SSE event stream, static UI
server/agent.js    Agent SDK sessions: streaming input, approvals, guard hook, costs, history, scheduler
server/watcher.js  shared timer, chat and state for the background watchers
server/brain/      the one-brain day: readers, verifier, Brain tools, builders, drafts (index.js, readers.js, prompts.js)
server/prwatch.js  PR comments, reviews and merges
server/pipewatch.js PR pipelines (resumes halted ones) and preview links
server/bitbucket.js Bitbucket API client and the CLI helper agents use
server/git.js      worktree create/remove, diff
server/notify.js   Web Push (VAPID keys generated into data/) and optional Google Chat webhook
server/store.js    JSON files in data/ (atomic writes), audit.jsonl
web/               Vue 3 + Quasar PWA
scripts/           open-the-laptop task and launchers (npm run autostart)
```

Transcripts are Claude Code's own session files (`~/.claude/projects/...`). Chats started here also appear in `claude --resume`.

## Not building (yet)

- Passkey login. Add it if the app is ever reachable beyond your tailnet (`lazy:` password and Tailscale cover a single user).
- Multiple users or a team. Add it if someone else needs access. It would need per-user auth, and API keys for everyone (claude.ai logins can't be shared).
- A Jira ticket picker UI. Add it if the "My open Jira tickets" quick action proves too slow.
- Forking from a specific message (forks are from the latest message only). Add it once forks are used regularly.
- An effort / thinking-level picker. Add it when you find yourself typing `/effort` in chats.
- Sandboxing (containers or VMs). Add it before letting the app run unattended on repos you don't trust.
