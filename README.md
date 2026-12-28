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

- **Home**: what needs you in numbers, one box to ask or assign anything (repo, model, permission mode and worktree are under **Options**; quick actions are set in `config.json`), replies to send, today's plan and alerts.
- **Chat**: messaging-app layout. Tool calls fold into a "N steps" row; tap it to see each command and its output. Text, up to 4 photos and up to 10 other files (PDFs, sheets, documents, logs; 25 MB each, 40 MB in all) per message, plus voice dictation. Files are saved in `data/files/chats/<chat>` (removed with the chat) and the agent gets their paths to open with Read or a skill.
- **Tickets** (in the sidebar): every ticket of yours, open or done in the last 14 days, by where it is in the team's workflow: To do, In development, In review, Preview testing, Ready to merge, Merged (develop and staging testing, UAT, release), Done, On hold. The stage comes from the Jira status and moves on when a PR shows more: an open PR is in review at least, a merged one is merged. Each ticket shows its task (working, queued, its chat), its PRs with approvals, pipeline and preview, and anything waiting for you (a builder's report or question, changes requested, a failed pipeline). Tap a stage or **Needs you** to filter. It updates when a task changes and every minute.
- **Jira attachments**: `jira_issue` lists a ticket's attachments and marks where screenshots sit in the text. Builders and the answer agent save them with `jira_attachments`; any other agent (or the terminal) with `node server/jira.js attachments FM-1234 [--out <folder>] [file name ...]`. They land in `data/files/jira/<KEY>`, which every session may read without asking, and are cleared after 30 days unused. Enter sends, Shift+Enter adds a new line. Change the model or permission mode at any time. Stop interrupts the current turn. Messages sent while the agent is working are queued.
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
- **Jira moves and time, automatic** (your decision, 11 Dec 2026): a task's ticket moves along by itself with your own Jira token, so it shows under your name: In Progress when a builder starts, Preview Testing when its PR opens, Develop Testing after the merge (the same moves the task card suggests; `tasks.jiraMoves` changes them). For work that ends without a PR (a data change, a config, an investigation), the builder moves the ticket on with `jira_move` and logs the time with `jira_log_time`. Only the task's own ticket, only when it's assigned to you and the token is yours; at most 8h per log, never twice within 30 minutes, and never for work a commit's `#time` already logs. Every change goes into the task's log, the Audit log (decision `auto`) and a push notification. `tasks.jiraAuto: false` in `config.json` turns it off.
- **Jira mentions** (`server/mentions.js`): every 5 minutes (`tasks.mentionsEveryMinutes`), plain code reads the comments on tickets updated since the last check, on any ticket, yours or a teammate's, and picks out those that @mention you (a real mention; typed text isn't one), by a person, not by you or an app. Long threads are read in full, edited comments count, and each comment counts once. The first check looks back a day; after the laptop was off, up to three days. Each mention notifies your phone ("Hanzla mentioned you on FM-1234") and becomes a question for the answer agent (Sonnet, read-only on develop). It reads the ticket and its thread, then says what they ask for: **Question**, **Issue** (something broken), **Feature request**, or **Other** (a review, an approval, an FYI), plus a one-line summary. It looks into it read-only and drafts a reply. If a builder is already on that ticket, it hears about the mention too. The card shows the kind, the request, the answer and the draft. **Reply on FM-1234** posts the reply on your tap, as a comment that really mentions them, and **Start builder** hands the work to a builder. `GET /api/mentions` shows the watcher's state; `POST /api/mentions/check` checks now; `tasks.jiraMentions: false` turns it off.
- **Triage of unassigned bugs** (`server/triage.js`; your decision, 13 Dec 2026): every 10 minutes, plain code searches for open, unassigned FM bugs in Backlog, To Do or Dev Ready. It skips migration and architecture work (labels RMS-Migration, Legacy-Source-PHP, ready-for-architect, External-Dep). The answer agent triages each one read-only: what's wrong, where it lives in the code, the fix's **size** (small, medium, large) and whether it is **clear**. A bug that turns up **after triage started**, and that it calls small and clear (an issue it's fairly sure of), gets a builder by itself, **at most 2 a day**. The older backlog (64 bugs on 13 Dec) is triaged **5 a day**, highest priority first, and never started by itself: tap **Start builder** on the card. The tickets stay **unassigned** and untouched in Jira: no assigning, moving, time logs or comments, unless you tap **Comment on FM-…**. Triage never gets in the way of your own work. It's queued behind your tickets, at most one triage builder runs at a time (so a builder is always free for you), and one waits while any of your tasks is queued. Settings: `tasks.triage` (`enabled`, `types`, `statuses`, `skipLabels`, `backlogPerDay`, `autoStartPerDay`, `everyMinutes`); `GET /api/triage`, `POST /api/triage/check`.
- **Review lessons, enforced and counted** (13 Dec 2026): during code-review a builder must run `scripts/lessons.mjs --diff .`, which prints the lessons for the changed files, each with its `[id]`. Agent Hub records each run, like a code-review run (`lessonsAt`). A ready report, and the commit gate, need one since the last code change (you can still commit anyway). The builder lists in `report_result` `review.lessons` the ids whose mistake its review caught. Each one counts once per task (`caught` on the lesson; Team page: "caught N× before a PR"), next to `hits`, how often the mistake still reached a reviewer. The task's scorecard shows the repeats it caught.
- **Google Chat questions, straight to the answer agent** (your decision, 13 Dec 2026): the Google scout (`brain/index.js scoutGoogle`) reads new DMs and @mentions every 5 minutes, day or night. Each message goes straight to the answer agent (`tasks.fromChat`), not through the Brain. A bare acknowledgement ("ok", "thanks", "theek hai", 👍; `tasks.chatter`) goes nowhere. The agent says what they want (**Question**, **Issue**, **Feature request** or **Other**), reads the thread when needed, and drafts a reply that you send with **Send reply**. The Brain hears of each message as low news, so it can plan around it, but it no longer decides whether to look into it. The first check looks back a day; after the laptop was off, up to three days. `tasks.chatQuestions: false` turns it off.
- **Messages that belong together** (25 Dec 2026): in a DM, Google Chat gives every message its own thread, so three messages in a row used to become three questions. Now a message joins the open question of the same person in the same DM (or the same thread of a space) when it comes within `tasks.chatGroupMinutes` (30) of their last one: one card, one reply. A new question waits `tasks.chatHoldSeconds` (45) for the messages sent with it. When more arrives after the answer, the answer is worked out again and the old reply can't be sent meanwhile. After the reply was sent, or a builder took it over, the next message is a new question.
- **Sending a reply**: from **Inbox** or **Home** (edit it in place, then **Send reply**), from the question's own chat (**Send reply**), or by typing there: "send it", "post the answer", "bhej do", "reply kar do". Inbox lists replies to messages of the last 3 days; older ones are under **Work → Messages**.
- **Checking matches the change** (25 Dec 2026): code-review and QA run in full once. After that, `check_plan` tells the builder what a later change needs, measured with git snapshots from the last real round: up to 3 files and 40 lines (`tasks.recheck`) needs only lint, the covering tests and a re-read (`quickCheck` in the report, kept in the task's log); more than that needs code-review and QA on the changed part only. Sensitive files (auth, permissions, migrations, payments…) always go back to code-review and QA, and a failed QA is always re-run, on the failed checks. Small changes add up from the last real round. A builder that starts the same round again anyway is stopped once and told what to do instead (`repeatWhy`). `tasks.recheck: false` brings back the full round after every change.
- **Fresh chat for a new round** (25 Dec 2026): a new round of review comments on a chat past `tasks.freshRoundAboveTokens` (150k; 0 turns it off) goes on in a new session instead of re-reading the whole conversation. It starts from a summary Agent Hub writes without a model call: the last report, reply drafts not posted yet, points settled in earlier rounds, the builder's handover notes from every report (decisions and why, what failed, facts found, what is open) and everything you wrote, word for word. The builder can search the old chat with `earlier_chat`, and the chat page still shows all of it. A chat without handover notes changes session only as before: over 150k and quiet for an hour. After five such rounds you get a notification comparing their cost with the earlier average.
- **Cheap checks before a review** (25 Dec 2026, `server/quickcheck.js`; `tasks.checksFirst`, `false` turns it off): code-review does not start until `quick_checks` has passed on the code as it is. Agent Hub itself runs ESLint on the changed files and the Jest and Vitest tests that import them (28 test files in 7 s for an API file), then hands the builder the review lessons for the change. A tool that is missing or does not finish in 4 minutes is named and holds nothing up. A test that failed before the change can be passed over, with how the builder knows, and the task's activity says so. It also shows how often these checks found something.
- **Built already?** (25 Dec 2026, `server/existing.js`): before a builder starts on a ticket, Agent Hub looks for an open or merged PR that names it, commits for it on any branch (also in another ticket's PR), commits on develop, and a Jira status past development. When it finds any, nothing starts: the ticket waits under Work, To review, with what was found, a link to the PR, **Start anyway** and **Not now**. A branch named after the ticket with no PR, or the Jira status alone, holds only a ticket that starts by itself; when you tap Start, the builder goes on with that branch.
- **Work already pushed** (25 Dec 2026): before a stopped ticket task goes on, and when Ship meets a conflict, Agent Hub looks for commits pushed to the ticket's branch from somewhere else (`git.pushedElsewhere`). The builder must compare first; Ship publishes nothing and says what was pushed.
- **Undo** (25 Dec 2026): Send reply and No reply needed in the Inbox wait 6 seconds in the browser (`ReplyCard.vue`), then go to the server. Closing the page before that sends nothing.
- **Search** (25 Dec 2026): Cmd+K or Ctrl+K finds pages, people, tasks and chats (`CommandPalette.vue`). Icons come from `scripts/icons.mjs`.
- **Stopping builders** (25 Dec 2026): **Stop builders** in the header, on every page, stops all of them and keeps new ones from starting, also after a restart; new tickets and review comments wait in the queue. **Resume builders** carries on where they stopped. **Stop** on one task (Work, Tickets or its chat) keeps that task stopped, also when new review comments come in, until **Start again**. Answers to messages go on: that agent only reads.
- **The repo's experts**: a builder hands work to `fams-backend-expert` and `fams-frontend-expert` (web-app's `.claude/agents`) when a task is large or spans both layers, and does small fixes itself. The `qa` agent stays the one that verifies. `security-reviewer` reads only, and only when a change touches login, permissions, tokens and the like.
- **Jira comments, through the poster** (your decision, 11 Dec 2026, no tap): a builder posts a comment on its ticket with `jira_comment`, writing `@Name` where someone should be notified. A small poster agent (`server/poster.js`, Haiku, about 10 s and under a cent) reads the ticket, finds each person among the project's team and the people on the ticket, and posts or refuses: it refuses a comment that isn't for teammates (a note meant for you), is about other work, or names someone it can't pin down. It can't change a word: Agent Hub's code posts the builder's exact text with your token, turning each `@Name` into a real mention, which notifies them. The code also refuses on its own, whatever the poster says: anything that looks like a password, key, token or a path on this machine; a mention the builder didn't name or the poster didn't look up; the same text twice; and tickets not assigned to you. There's no daily cap (your decision, 13 Dec). Each comment goes into the task's log, the Audit log (`auto`), the scorecard and a push notification; the poster's own chats are on the Team page. `tasks.jiraComments: false` turns it off; `tasks.posterModel` picks another model. PR replies and Google Chat messages still wait for your tap.
- **Reviewer model by diff** (`agent.js` `REVIEW`, `pickReviewer`; your decision, 13 Dec 2026): code-review's reviewer sub-agents run on Sonnet. A big change (8+ files or 300+ changed lines, new files included) or one that touches sensitive files (auth, login, permissions, roles, tokens, secrets, crypto, security, migrations, payments) gets **Opus**. The choice is made once per review round, logged on the task ("code-review by Opus: a big change: 12 files, 480 changed lines"), and shown on the scorecard. QA keeps its model. Settings: `review` in `config.json` (`model`, `bigFiles`, `bigLines`).
- **Questions about your PRs, and merging develop** (your decision, 17 Dec 2026): when a Chat message or Jira mention is about one of your open PRs (#6239 or its link, or the open PR of the ticket it names), the answer card's button is **Work on PR #6239**, or **Merge develop into #6239** when they ask for develop to be merged in (it conflicts, or is behind). It opens that PR's own task again, in its chat and worktree on the PR's branch, or makes one when it has none. For a merge, Agent Hub's code merges develop there: with no conflicts the merge commit waits for your **Ship**, which pushes it; with conflicts the builder resolves only those files, runs code-review and QA, and Ship makes the merge commit (in the team's format) and pushes. A ticket task marked done opens again from **Start builder** too, instead of being refused. In an answer chat, what you write gets a new answer with the reply rewritten to fit (Agent Hub reminds the answer agent once if it only replies in the chat). "post it", "send it" or "just post the msg" sends the reply on the card; a longer message with post or send in it sends the rewritten reply once the answer agent agrees you asked for that.
- **Score** (on the scorecard): a 0–100 score for each task with a report, and the average of the last 7 days next to the 7 before. Points: reviewers after Agent Hub's push 30 (no change requests 30, one round 15), QA passed 20, code-review rounds 10 (one 10, two 5), commit gate kept 10, worked on its own 15 (never asked 15, once 8), cost against the typical task 10 (at most typical 10, at most double 5), no stalls 5. A part that doesn't apply (no code, nothing pushed, QA verdict not kept) is left out and the rest scaled to 100. Grades: 85+ Great, 70+ Good, 50+ Fair, else Poor. **Why** shows each part. **Only the builder's own work is scored** (your decision, 15 Dec 2026): once you write in a task's chat, what follows is led by you, so the score stops at your first message there (or at the end of the turn you wrote in, if the builder hadn't reported yet). The cost, code-review rounds, QA runs and reports after it show on the card as "after you wrote", with a **You in the chat** cell, and aren't scored; "typical" is the median of builders' own runs. Commits, the commit gate and reviewers after the push still count whole. Tasks from before 15 Dec were cut once from their chat history; their cost before the cut is estimated from token use (shown with ~).
- **Scorecard** (task card → Show details, above Activity; `GET /api/tasks/:id/scorecard`, `server/scorecard.js`): how the task's work went, each number next to the median builder task of the last 7 days. Cost (the SDK's own figure); tool calls, with the most used; guardrails (calls blocked, approvals you answered, actions Agent Hub took for you); code-review rounds; QA; times it asked you; signs it took long; start to first commit (a commit made by hand doesn't count); commits past the gate ("commit and push anyway", recorded from now on); for a PR, reviewers' change requests read from Bitbucket and how many came after Agent Hub's push (a review that opens with "OK to merge", LGTM or Approved counts as approval, unless it adds "but", "once" or a question); and the task's Jira moves and worklogs. The tool counts come from the audit log, the rest from the task's own record. Bitbucket comments are cached for 10 minutes. Nothing in it is sent anywhere.
- **pre-commit gate**: `git commit` is blocked if code (not `.md`/tests) was edited after the chat's last `verify` skill run. The agent is told to run `/verify`, fix, and commit again (same rule as the CLI; it works even with `--no-verify`).

These rules are guardrails, not a sandbox. An agent that's determined to get around a regex can. The other protections:
- Tailscale and the password keep strangers out.
- Approval prompts gate risky actions.
- `maxTurnMinutes` (auto-stop).
- `compactAtTokens` (400000): a chat whose conversation passes this size is summarized and goes on from the summary; the chat shows a line where it happened. Leave it out for Claude Code's own limit (967k on a 1M model).
- `idleMinutes` (idle sessions are shut down and resumed on the next message).
- Login is rate-limited (5 tries per 15 minutes).
- Cookies are HttpOnly and SameSite=Strict.
- Every write request must carry an `x-agent-hub` header.

## Office (3D)

`#/office` shows the agents as people at laptops, live, and you walk around as their manager. Every task builder, answer agent, planner and watcher has a desk; a running QA, review or expert sub-agent sits with the specialists, linked to the builder that started it. The laptop shows its last steps, and the board on the wall where each task is.
- `web/src/office/crew.js`: who is there and what they do, from the live state (tested in `tests/office.test.mjs`)
- Somebody's panel lists the mistakes on their task's record; Punish (paper balls, push-ups, the corner) and Fight (a boxing match, rules in `web/src/office/fight.js`) are for fun and never reach the agent
- `web/src/office/scene.js`: the room, three.js only; loaded when the page is opened

## Config (`config.json`)

- `repos`: `{ name, path, remote, baseBranch }`
- `models`: the model picker list (`value` is the model ID)
- `defaults`: model, permission mode and worktree preselected for new chats
- `quickActions`: `{ label, icon, prompt, model?, permissionMode?, worktree?, repo? }`. Prompts can be slash commands such as `/sheriAgent`.
- `schedules`: `{ "action": "<quickAction label>", "at": ["10:00", "15:00"], "days": [1,2,3,4,5] }` (local time; days 0 = Sunday)
- `rules`, `limits`: see above
- `prWatch`, `pipelineWatch`: see PR watcher and Pipeline watcher above
- `tasks.aiReady`: a ticket newly assigned to you that is labelled `ai-ready` starts a builder by itself; other tickets wait for **Start**. `tasks.assigned` (on for the demo, 14 Dec 2026; set it to `false` to go back): **every** ticket newly assigned to you starts a builder by itself, labelled or not. Tickets already assigned when Agent Hub first looks, or with your open PR, are left alone. Commit, push and the PR still wait for your tap.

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
