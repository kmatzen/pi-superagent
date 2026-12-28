# Operator guide

Most of the time, the issue is the only window you need. Ask for a change there, answer any questions
in the thread, and review the pull request when it arrives. If you want to see a command run or help
a worker past a snag, its terminal is open to you too.

## Ask for work

Open an issue in the repository you configured with `superagent init`. A sentence about the outcome
and one detail that matters to you usually give the worker a good place to start.

> **Show the export shortcut in the Help menu**
>
> I always forget how to export from the keyboard. Could you show the existing shortcut beside
> Export in the Help menu? Please use the same wording as the File menu.

The **judge** reads new requests and decides which ones call for action. When it accepts yours,
the router acknowledges it on the issue. Look for a tab with that issue number in the
`superagent` herdr workspace. Inside is the **worker**, the pi session doing the work.

An aside to a teammate can stay an aside. If the judge passes over a comment, you can find its
reason in the engine log. Once your issue has an open ticket, further comments go to the worker.

### Who can start work

By default the router accepts authors whose GitHub association is `OWNER`, `MEMBER` or
`COLLABORATOR`. The panel counts requests from other authors as filtered. To choose the permitted
accounts yourself, set `PI_SUPERAGENT_ALLOWED` to their logins. This list replaces the default rule.

### Follow up and review changes

Comment on the issue to steer an active worker. If it needs a decision, it posts a question on
the thread and the panel lists it under *Needs a person*. Reply there to continue.

For a code change, the worker opens a pull request and the router links it on the issue. The panel
shows `review of #N` while the PR is open. Comments and reviews on that PR reach the same worker.
Merging ends the ticket as merged. Closing the PR unmerged also ends the ticket, and you can
comment on the issue to ask for another attempt. The router checks PRs in other repositories every
two minutes. An answer, investigation or operation can finish with the worker’s ready report.

When one issue needs several PRs, in one repository or across several, the worker lists them in
the order you should merge them. The router keeps one status comment on the issue, edited in place:
each PR in that order, its state (draft, ready to merge, conflict, merged), and who acts next. Each
report links it. When you merge one PR and others stay open, the worker is woken to make the
follow-on change the rest need, such as a version pin or a rebase. The ticket ends when the last
PR is merged or closed.

A comment or submitted review on a PR without a ticket goes to the judge. The router replies in
that PR’s conversation.

A ticket that is waiting on your decision is quiet on purpose. Once its report is *ready* or
*blocked* on a PR, the router re-reads that PR (state, head, comments) and the last person who
answered the issue before it starts another worker. When neither has moved it starts nothing and
logs `dispatch.stale` — your last receipt is still the truth. To run the ticket again anyway,
comment on the issue; an answer is a change, and so is a push, a comment on the PR, a submitted
review, a merge. Every settled ticket also gets one worker a day regardless
(`PI_SUPERAGENT_FRESHNESS_REDISPATCH_HOURS`), and a PR the router cannot read is never a reason to
withhold work: that says `dispatch.freshness_unreadable`, once per ticket, and starts the worker.
Nothing here delays a worker you were promised: a check the last worker asked for, and the callback
it set for itself, start a worker on the pass they arrive.

### Choose the GitHub accounts

Workers open PRs as the account signed in through the local `gh` CLI. Blocking `gh` with
`PI_SUPERAGENT_BLOCKED` disables that workflow. By default the router uses the same account and
adds a hidden marker to its comments so it can distinguish them from yours.

To have the router reply under its own name, give that account access to the watched repository.
Save its token in a file only you can read, set `PI_SUPERAGENT_GITHUB_TOKEN_FILE` to the path and
`PI_SUPERAGENT_GITHUB_SELF` to the login, then restart. Look for `githubAs="token file"` in the
`router.start` log entry. Workers still use the local CLI account, which the router also uses to
read their PRs.

### Stop a ticket

Close the issue to stop its ticket on the next poll. When a ticket is waiting for its own PR,
merge or close that PR to record the review outcome. Reopen the issue to request work again.
You can also stop a ticket through the local panel API.

```sh
curl -X POST -H 'x-superagent-request: 1' "http://127.0.0.1:8788/api/tickets/<id>/stop"
```

**Stopping is final.** The stop withdraws the ticket’s mandate: intake skips later comments on
that thread, the router’s own wake-up refuses the ticket, and the queue will not take it — new work
on the same ask needs a fresh accept. A worker that has stalled, hung, or gone quiet is not a
reason to stop: it is a reason to retry.

### Retry a stalled ticket

`retry` ends the stalled assignment and starts a fresh worker on the same workspace, with the
ticket, its checkout and its history kept. The panel puts a **retry** button beside **stop** on any
ticket core considers stalled: one whose worker last reported `blocked` or `failed` with no newer
message from a person, or whose delivery to its worker failed. A ticket on a run refuses it, so the
lever cannot recycle a worker out of its slot.

```sh
curl -X POST -H "x-superagent-request: 1" -H "x-superagent-token: $(cat ~/.pi/superagent/panel-token)" \
  -H 'content-type: application/json' -d '{"reason":"the worker hung inside one command"}' \
  http://127.0.0.1:8788/api/tickets/<id>/retry
```

This is the lever for the state in pi-superagent#234 — a worker silent for hours inside one tool
call, whose slot the lease had already handed to the queue. Its ticket now says so on its own
thread (the quiet, lease and deadline reports go to the thread, not only to the panel), and the
answer that keeps the ticket is retry.

## Watch a worker

To see the work itself, open the herdr tab labeled `#<issue> · <title>`. It’s an ordinary pi
session. You can read the output, type a suggestion or press Esc to interrupt a command. For a
view across all your issues, open the local panel. It shows what’s running, what’s queued and
which workers need an answer. [Open the panel](http://127.0.0.1:8788/)

The **engine log** tab tells the other half of the story. It records when the router checked
GitHub, what the judge decided and when a worker started. To follow the same log from another
terminal, run `tail -F ~/.pi/superagent/engine.log`.

## Manage the router

```sh
superagent status    # 0 healthy · 1 down · 2 up and not beating · 3 waiting for setup · 4 a part is failing
                     #   · 5 an engine is running with no tab (a start would run a second one)
superagent remedy    # what the health job runs: 1 starts, 2 and 5 restart, 0 and 3 and 4 do nothing
superagent restart   # stops the engine and PROVES it stopped before starting a new one; workers keep running
superagent stop      # leaves a marker, so the health check will not restart it
superagent stop-ticket ID REASON   # stop one ticket from the shell; the reason lands in its record
superagent abandon-pull ID THREAD REASON   # stop waiting on one pull request: `#14`, `o/r#14`, or its URL
superagent start     # clears the marker; refuses a checkout with uncommitted code (--allow-dirty overrides)
superagent backup    # one sqlite-safe copy of tickets.db per day into <state>/archive, last 14 kept
```

**`status` reports two things, in two words, because they fail apart.** `engine:` is the process that runs
the router loop — its pid, when it booted, the repository it booted on, how old its `health.json` is. `tab:`
is the herdr tab that shows it. A tab can be up with no engine behind it (pi booted, the supervisor never
came up: code 2), and an engine can tick with no tab (herdr forgot the agent: code 5). Measured 2026-11-23
19:15, the second one: `stop` answered "not running", `restart` opened a second tab, and the first engine
kept the board repository from its own boot for an hour — the `PI_SUPERAGENT_GITHUB_REPO` written into
`config.env` that day never took effect, because the router that answered was the old process. That is why
`restart` now proves the stop: it waits for the engine's pid to be gone (SIGTERM, then SIGKILL) and for its
panel port to be free, and it fails naming the pid it could not stop instead of starting a second engine
over it. `start` refuses the same way, so a doubled router cannot be created by accident.

Read `engine: up (pid …, booted …, githubRepo=…)` when a setting you changed has not taken effect: it names
which engine you are talking to.

In a checkout, the same script is `scripts/superagent`.

A third failure shows up in neither word: the **judge** — the headless session that decides every new request —
takes a prompt and starts no run. Measured 2026-11-25: 182 prompts, 80 runs, 69 settles, and triage decided
nothing for 47 minutes with `engine: up` the whole time. Every prompt the judge takes is watched for the run it
owes: a session that starts none inside `PI_SUPERAGENT_JUDGE_READY_MS` (120 s) is disposed, its evals are
re-asked, and the router opens a fresh session in its place — its own form of `superagent restart`. Only when the
reopens in the current window are spent do judgements fall back to the operator pane, and `superagent restart`
is the last resort.

The recovery is bounded, and the bound is a window (`PI_SUPERAGENT_JUDGE_REOPEN_WINDOW_MS`, 30 minutes), not a
lifetime allowance. A lifetime one self-destructs: measured 2026-12-15, four stalls in 19 minutes spent all three
attempts, and because the budget refilled only on a turn that decided — which needs the session a reopen buys —
the fleet ran with **no judge session for 4 h 54 m** and 64 judgements answered in your pane, until you restarted
it (agent-inbox#1761). Two more parts of that outage are fixed with it: a session that opens is now fed every
candidate the engine still owes an answer to, including the ones the pane was handed and never answered (they
were dropped, which is why the panel read `queued: 0` with evals owed), and an eval expiring on its own deadline
no longer stamps `lastDecisionAgeSec`, so that clock tells you when nothing has *answered* (it had been reading
135-140 s of its 900 s threshold for hours while the last judgement grew 3 h 18 m older).

The stall a person hears about is measured on the request, not the clock: the oldest eval the judge owes an answer
to. Past `PI_SUPERAGENT_JUDGE_STALL_MS` (15 min) it fails `status` with a `judge` part (`no answer for 47 min
on 6 eval(s) the judge owes`), publishes `unansweredAgeSec` and `lastDecisionAgeSec` in `health.json` and on the
panel, writes `judge.stalled` to `engine.log` every five minutes, reaps and reopens the session, and posts one
board comment per day. That part is a 4, so `remedy` leaves it alone. A quiet board never raises it: an idle fleet
has no unanswered eval at any age, whatever the age of its last decision says — the old rule read that age, and a
board idle for 26 minutes raised the alarm in the tick its first new eval arrived, 44 s before the judge answered
it (agent-inbox#1281). The age of the oldest owed eval is kept across a requeue, so recovery does not restart the
clock it is measured on.

A `judge` part that is not `ok` says which half is wrong, in the fields `health.json` and `/api/state` carry:
`session`, `ready`, `asked` (prompts that session was fed), `sessionAgeSec`, and `recovery`
(`ok` / `burst` / `exhausted`). `session: ""` with `asked: 0` and evals owed is the shape that read as a healthy
router for 4 h 54 m on 2026-12-15: a session that has not run yet and no session at all both printed
`ready=false, wedged=false`, so nothing distinguished them. That is `state: "error"` now, and it says
`judge session none is not ready: fed 0 eval(s), 3 eval(s) owed, recovery=burst`.

`start` also closes the tabs a dead pi left behind: 10 labelled `engine` with no pi in them survived the restart
that day, and each `start` added one.

The pane fallback has its own part, because answering from your own pane is not healthy triage and reads as
healthy. A pane decides in about a minute, so no eval is ever owed for 15 minutes, so the stall rule above never
fires — and the stall rule was the only thing that reopened a reaped session. Measured 2026-12-03: one reap at
08:36, then 177 judgements answered in the operator's pane over 17 hours, `engine: up`, `health.json` green, and
no `judge.reopen` line at all. Now the fallback asks for the session back itself, bounded by the same window, and
a pane that has carried triage past `PI_SUPERAGENT_JUDGE_STALL_MS` fails `status` with
`no judge session: 177 judgement(s) answered in the operator's pane for 1020 min`. `paneFallbacks` counts them on
the panel and in `health.json`, and every `eval.deliver` line names the `thread=` it asked about. A card the pane
was handed and never answered is not left there: the next session the router opens is fed it, and
`judge.eval_requeued eval=… target=judge` says so.

The handover is triggered by the ask itself. A judgement delivered to a lane with no session, a wedged one, or one
that has taken prompts and reported no run past `PI_SUPERAGENT_JUDGE_READY_MS`, reaps that session, hands the card
to your pane, and asks for the replacement there — it does not queue the card where no session will read it.
`judge.owed_requeued count=N target=judge` names how many owed cards moved with it, and that count is said out
loud because on 2026-12-15 it was always zero: 71 cards went to the pane, no line recorded a re-ask of a session,
and a failed session open silenced `judge.reopen` for the rest of the process (the retry remembered its own
failed attempt and refused to run again).

Settings live in `~/.pi/superagent/config.env`. [`config.example.env`](../config.example.env), shipped
with the package, explains each setting and its default, and `npm test` keeps that promise: a key the code
reads with no line in that file, or a documented default that is not the number the code applies when the
key is unset, fails `test/config-keys.spec.ts` (agent-inbox#2114). Restart to apply a change: the file's value wins over
what the starting shell inherited, and the script prints the line it replaced (`superagent:
PI_SUPERAGENT_MAX_WORKERS=14 from …/config.env replaces the inherited PI_SUPERAGENT_MAX_WORKERS=12`), because
a router stamps its environment into every child it starts and a number it booted with used to be permanent
and silent — the box ran four hours at `cap=12` on a file declaring 14 (agent-inbox#1434). When a setting you
changed has not taken effect, `status` names the engine you are talking to and when it booted; a `tick` line
whose `n` keeps counting is the same router, not a restarted one.

On macOS, the launchd job in [`launchd/`](../launchd/com.example.superagent-health.plist) runs
`superagent remedy` every minute; on Linux, the pair in [`systemd/`](../systemd) runs the same pass every
minute. It **starts** a router that is down (code 1) and **restarts** one that
is up and not beating (code 2, the stalled tick loop), which is the fault a running router refuses to fix: the
router is up, so `start` answers "already running" and the stall would stay loud and permanent. It restarts
the engine that ticks with no tab (code 5) the same way, because the remedy for that one is a start, and a
start over a live engine is the fault. It does nothing to a router that is healthy (0), waiting for setup (3),
carrying a part a restart cannot fix (4), or stopped on purpose: `remedy` honours the stop marker on its own,
so a deliberate stop stays deliberate. A parked loop is
recovered within a minute, and a restart costs the router's tab and nothing else, because the workers are
their own sessions and the new router adopts them. Restarts are capped at one per
`PI_SUPERAGENT_RESTART_COOLDOWN_MIN` (30), so a fault a restart cannot fix cannot restart the router forever —
and a healthy beat clears that cap, because a loop that dies in the boot right after a watchdog restart used to
be outside the remedy for the full cooldown (measured 2026-11-11: an outage lasted 25 minutes that way).
The cap is lifted for one fault, and the cooldown is not the cover for it: an engine the kernel records as
**stopped** (state `T`) is a router that answers `kill -0` and ticks no more, so the pass names it, restarts it
regardless of the cooldown, and resumes it (`kill -CONT`) before it ends it, because a stopped process queues
SIGTERM unheard and the only signal it would answer is the one that loses work.

Install it once, on macOS:

```sh
superagent launchd install
```

It renders the shipped `launchd/com.example.superagent-health.plist` with `$HOME`, boots out any job
already loaded, writes `~/Library/LaunchAgents/com.example.superagent-health.plist`, bootstraps it, and
ends with the check below, so the command that installed the job also proves it. It is the only path that
writes; nothing in the runbook is hand-rendered any more.

The job finds `superagent`, `pi` and `herdr` on its own PATH: Homebrew's directories, `/usr/local/bin` and
`~/.npm-global/bin`. If `command -v superagent` or `command -v pi` prints a directory outside those, as nvm's
do, add it to the job's PATH in `launchd/com.example.superagent-health.plist` and run `launchd install`
again. From a checkout, run `launchd install` from that checkout and again after every upgrade of the
script: the job runs the `superagent` on its PATH, so a checkout install wants that checkout's script on
the PATH it gets.

On Linux the pair is a per-state-directory template, because `remedy` acts on one state directory and its exit
codes are that router's contract. Enable one timer per router, with the state directory escaped by
`systemd-escape` (the leading slash becomes a leading dash):

```sh
systemctl --user enable --now "superagent-router-watch@$(systemd-escape --path "$HOME/.pi/superagent").timer"
systemctl --user list-timers 'superagent-router-watch*'      # the pass is due in under a minute
journalctl --user -u 'superagent-router-watch@*' --since today
```

Copy the two units into `~/.config/systemd/user` first, from `systemd/` in the package or the checkout, and run
`systemctl --user daemon-reload`. A box with no per-state timer has no watchdog, and `systemctl --user
list-timers 'superagent-router-watch*'` printing nothing is what a five-minute fleet outage looks like from the
outside: on 2026-11-30 a worker's probe killed the live router with `pgrep -x pi`, and nothing started it again
for five minutes.

A job installed from an older file heals nothing. The one to look for runs `cd $HOME/git/` plus a checkout
path and then `./scripts/superagent status`, which checks and heals whatever repository that path names
today, and whose only remedy is `start`: it answers "already running" every five minutes over a stalled
router. You no longer read `launchctl print` and compare by eye — `launchd check` is that comparison, and
the repo test runs it, so the runbook and the code cannot drift apart. It renders the shipped plist with
`$HOME`, compares its command against the installed file and the arguments `launchctl print` reports for
`gui/$(id -u)/com.example.superagent-health`, and refuses a command that is the `cd`-into-a-checkout form
or lacks `--respect-stop remedy`. Any difference exits non-zero naming the installed command, the shipped
one, and the fix:

```sh
superagent launchd check    # read-only: the installed job (file and loaded) against the shipped plist
superagent launchd install  # the only path that writes: render, bootout, write, bootstrap, prove
```

Run the check after every upgrade of the package; a check that exits 0 is the record that the watchdog on
the box is the watchdog in the package.

`/tmp/superagent-health.log` carries every pass, each line dated, so a remedy that repeats reads as one:
`2026-11-09T15:20:03Z health: running and not beating: health.json is 16 min old ...; restarting the router`.
The job ends with `superagent backup`: once a day it writes an integrity-checked copy of `tickets.db` into
`<state>/archive`, keeping the last 14. The database is the queue, the read positions and the receipts; a box
that loses its disk loses all of it, and the code rebuilds from a clone in a minute.

`superagent start` refuses a checkout whose `src/` or `scripts/` has uncommitted changes, because the router
runs those files as they are: on 2026-11-10 an uncommitted edit to the script ran live and posted on the board.
`--allow-dirty` (or `PI_SUPERAGENT_ALLOW_DIRTY=1`) launches mid-edit anyway.

### Keep the git credential out of .git/config

A remote URL that carries its credential — `https://x-access-token:ghp_…@github.com/org/repo.git` — is a
live secret in a file git writes 0644. Every user and every process on the box reads it, and the first
`git remote -v`, `git config --list` or failed push a worker prints carries it into a transcript, a board
row, an issue body. Measured on the deployment box (issue #314): the watched checkout's `.git/config`,
`-rw-r--r--`, held a 40-character `ghp_` classic token with `repo` scope — read/write on every repository
the account reaches — and one settled ticket checkout, written 18 hours later, held that same token.

`superagent start` refuses to deploy over one, `setupProblems` reports it (status code 3), and a worker is
refused a clone that carries one. Every finding prints masked: a guard that echoed the token it found would
publish it. A token carried in a config **section name** counts too —
`[url "https://x-access-token:ghp_…@github.com/"] insteadOf = git@github.com:` is a documented way to make a
token the credential store, and it puts the secret in a header rather than a `key = value` line. Measured
before that was closed: the scanner returned no findings for exactly that file, so `status` and the panel
called the box clean while `start` refused it. One file, one answer: `url (section name)`.

**The router masks what it publishes.** A worker's report quotes what the worker printed, and `git remote -v`
in a checkout that stores its token in the remote URL prints the token. Every issue comment the router posts
passes through the same mask, so a token and a `://user:password@` URL leave the box as `ghp_***` and
`://user:***@`, and the log records the count only (`github.credential_redacted`, `count: 2`) — never the
value. A body with nothing to mask is posted byte for byte, and masking is idempotent, so a report quoting the
guard's own masked line is not a finding. The mask sits on the write, not in a prompt, so no future wording
skips it. It cannot cover what a worker publishes by itself — a worker's `gh pr create` body goes out of its
own shell — which is why moving the credential out of the URL, and rotating one that URL exposed, stay the
primary controls and this is the backstop.

**The router masks what it reads.** A token pasted into an issue body, a comment, a review, or a followed pull
request's thread is masked on the way in, so the trigger text the engine stores — and re-reads to every later
worker on that ticket — carries `ghp_***`, not the value. Shapes covered: `gh[pousr]_`, `github_pat_`, `xox*`,
`xapp-`, and `://user:password@`. The log records the count only (`github.ingest_credential_masked`,
`pull.ingest_credential_masked`). It protects the agent's store, not the board: the comment a person pasted
stays on GitHub, visible to every reader of the repository, until that person deletes it — and the token stays
live until they revoke it at <https://github.com/settings/tokens>. Measured 2026-11-24: one `repo`-scoped
classic token pasted into a board issue reached three workers over two hours, and the router published it to
seven more issues before anyone noticed.

Move the credential out of the URL and into a file only you can read:

```sh
umask 077
printf '%s\n' '<the token>' > ~/.pi/superagent/deploy-git-token            # 0600, and the file is the store
cd ~/git/pi-superagent
git remote set-url origin https://github.com/kmatzen/pi-superagent.git     # the same URL, credential removed
U=credential.https://github.com/kmatzen/pi-superagent.git
git config --local "$U.useHttpPath" true
git config --local --add "$U.helper" ''                 # clears the helpers inherited from ~/.gitconfig
git config --local --add "$U.helper" '!f(){ echo username=x-access-token; echo "password=$(cat "$HOME/.pi/superagent/deploy-git-token")"; }; f'
chmod 600 .git/config
git ls-remote origin HEAD && git push --dry-run origin HEAD                # the helper answers for this repo
git remote -v                                                             # prints no secret now
```

The empty `helper` line is what makes it work on a box whose `~/.gitconfig` already names a helper: the
first helper that answers wins, so an inherited `gh` helper hands git a *different* account's token, and a
private repository answers that account 404. Measured here — `gh` is signed in as an account that cannot see
the repository, so `gh auth git-credential` is not a usable store for this checkout, and the clone that
proved it failed with `Repository not found` until the inherited helpers were cleared.

`PI_SUPERAGENT_WATCHED_CHECKOUTS` adds checkouts to the scan. The deployment's own checkout and the ticket
checkouts under the worktree root are always scanned, and the ticket checkouts are looked for one level past
the ticket directory: the product clones into `<worktrees>/<ticket>/`, while a worker told "clone into your
workspace" clones into `<worktrees>/<ticket>/repo/` — measured, 26 of the 29 live checkouts are the second
shape. A linked worktree is read through its common dir, because that is where its remotes live. The scan
descends one level and no deeper, so a `node_modules` full of nested `.git` directories costs nothing.

"The deployment's own checkout" is the checkout the `superagent` command lives in, followed through a symlink:
a link on your PATH (`npm install -g` leaves one, and a hand link into a checkout is the documented
alternative) points at the same checkout it was written in, so the scan cannot be dodged by how the command
is installed. Measured before that: through a link, the guard scanned the link's own directory, found no
checkout, printed nothing, and `start` exited 0 over a checkout holding a `repo`-scoped token.

Rotating a token a URL has exposed is a web-UI action: GitHub exposes no API for creating or rotating
personal access tokens (a classic token asks 404), and a `ghp_` classic token cannot be scoped narrower than
`repo`. Mint a fine-grained token for the one repository with `contents: write` and `pull_requests: read`,
write it into the 0600 file, and `git ls-remote` proves the swap. Rotation then touches no git config.

Read which file feeds which role before you narrow a scope, and rotate every token the box holds, not only
the one the URL exposed. `PI_SUPERAGENT_GITHUB_TOKEN_FILE` is the router's own GitHub identity — it reads and
writes the watched board repository, files issues and posts receipts — and `PI_SUPERAGENT_WORKER_TOKEN_FILE`
is the identity a worker pushes its branch and opens its pull request as. Neither is the deployment's git
token, and scoping either one to a single code repository stops intake or stops the worker's push: the
one-repository recipe above is for the git credential only. Measured on the deployment box: three 0600 token
files in the state directory — the GitHub token (one file behind both settings above), the deployment's git
token, and the panel secret — and two of them are *separate* `repo`-scope classic tokens, so the URL exposed
one while the other kept read/write on every repository the account reaches.

Revoking the token is also what cleans the copies you cannot see: every worker home keeps a 0600
`~/.git-credentials` holding the worker token (62 of them on this box, written by the deployment for workers
that never finished). The ordering is code now, not a sentence you have to remember: the startup pass
(`purgeWorkerHomes`, `src/pi/git-credentials.ts`) enumerates every such file under `<state>/worker-homes`,
logs each one masked and fingerprinted as `credential.worker_homes_pending count=N`, and leaves the tree
intact — the homes are the inventory of who held the token. Revoke the token in GitHub's web UI, then record
a revocation naming the fingerprint the pending line printed: write it into `<state>/revoked-credentials`
(one per line) or into `<state>/worker-homes/<home>/.git-credentials.revoked`, and the next startup deletes
that home and logs `credential.worker_homes_purged count=N`. Deleting before revoking is what the code now
refuses.

## When several issues arrive at once

By default, four workers can run at once. If you open a fifth issue while all four are busy, its
ticket waits in the queue on the panel. A worker waiting for your answer can **park**. It keeps
its tab and its conversation history, and another ticket can use the free slot. When you reply,
the parked worker picks up where it left off. Set `PI_SUPERAGENT_MAX_WORKERS` to change the limit.
A router restart obeys the same limit: surviving workers take the slots in board order, a survivor
that finds none is retired, and its issue relaunches when a slot frees.

The judge reads one request at a time. Workers can build and test side by side, so their
instructions ask them to limit parallel jobs and clean up any processes they start. If a worker
goes quiet for 15 minutes, it appears under *Needs a person* on the panel. A long build can be
quiet, too. Take a look in the tab before interrupting it.

Two rules take slots back without you typing anything (agent-inbox#1085, measured 2026-11-28: a
worker sat `busy: false` for 58 minutes inside `running: 8` of 8 while 20 asks starved). A worker
whose session has **settled and stayed quiet** for 20 minutes (`PI_SUPERAGENT_WORKER_IDLE_PARK_MINUTES`)
is parked: its slot goes to the queue, its tab closes, and its ticket gets a comment saying it ran
dry — engine.log says `worker.idle_parked`. A worker whose turns keep producing **no file write, no
test run, no commit and no pull request** is stopped after 12 of them
(`PI_SUPERAGENT_WORKER_SPIN_TURNS`), once, and the ticket gets a comment quoting the last thing it
was reasoning about so you can redirect it — `worker.spinning`. Neither deletes anything: the
workspace keeps every change, and a comment on the ticket starts a fresh worker there.

Label an open issue `priority:high` to put it in the next free slot. The launch queue is ordered
by that label first and oldest updated second, so a flagged thread whose worker is already queued
takes the slot the moment one frees, and one priority launch per tick, because 38 pending tickets
sharing 4 slots starves just as well in a priority lane that takes them all — once the tick's one
priority launch is out, the queue resumes its oldest-first order. The label never bypasses the
worker cap: it ranks the queue, it does not add a worker, and the daily relaunch cap rises from two
per thread to six. Every launch line in `engine.log` names the lane that won — `wonSlot: priority`,
`wonSlot: oldest-starved` (queue win by age) or `wonSlot: unanswered` (the thread has operator
input no worker delivered) — and the panel's ticket row repeats it under *wonSlot*. Measured
2026-11-19, the reason the label exists: parking four tickets freed all four slots, and the router
refilled them in 45 seconds with the oldest asks. Parking is not a stop either, so answer or
withdraw the replies on a thread you want to keep parked: a parked thread with unanswered operator
input re-earns a worker up to twice a day, labelled or not.

A worker that reports `waiting` names a time for the next check, and the router keeps that appointment
(`wake.scheduled`, then `wake.fired`). A `waiting` report that names no time gets one anyway, six hours out
(`wake.defaulted`, and `PI_SUPERAGENT_WAKE_DEFAULT_HOURS` moves it): measured 2026-11-30, 19 tickets were sitting on
that last word 13 to 58 hours, 18 of them with no time named and none of them with an appointment, with the fleet at
3 slots of 8 (agent-inbox#1127). A park whose appointment has passed is work again, and the ready sweep takes the
thread back — its own worker returns to an open ticket (`sweep.reasked`), and a thread whose ticket ended on its
merged pull request is put to the judge (`sweep.emitted … parked=true`). A `blocked` end, a `failed` end, and a
ticket with a question standing are not: those wait for you, and nothing in this lane re-asks them. When what it
waits for is a pull request the router already
reads, the event fires first (`wake.event ticket=… reason=checks_failed|checks_passed`) and the
appointment is spent. Red checks wake it at once; green with auto-merge armed wake nobody, because the
merge ends the ticket; green with no auto-merge wakes it, since a person has to merge. The timer stays
for what the router cannot see — a remote job, a person — and `node scripts/measure-timed-rechecks.mjs
<owner/repo> <fromISO>` reports the share of status reports that end in a timed re-check. Measured
2026-11-20, 82 of 155 reports in one 24 h window did just that, each a whole agent session spent
re-reading a check that had finished an hour earlier, on a box with 33 tickets queued for 6 slots.

### Several issues target the same file (2026-12-27, agent-inbox#2183)

Campaign asks concentrate on a few shared files: measured 2026-12-26, 11 open issues targeted
`src/pi/extension.ts`, 9 targeted `src/pi/worker-role.ts`, 10 targeted `docs/operator-guide.md`. Every
pair of pull requests on one of them, ordered by nobody, is a rebase the newer author pays once the older
lands — and a rebase here re-runs the expensive green command, `npm test`, ~102 s across 1513 tests. One
formatter pass over a hot file manufactures that conflict for every sibling: five agents each writing the
whole of one shared file, every pull request green alone, pairwise conflicts paid later (agent-inbox#2175).

Order the group once, by label: on each issue, and on the pull request that implements it, add
`merge-group:<path>:<n>` — the shared file and its merge order, lowest `n` first, e.g.
`merge-group:src/pi/extension.ts:17` (the number is the position in the merge order, nothing more). A
person assigns these; nothing in the code invents an order. CI then
runs `scripts/merge-serialisation.mjs check` in seconds, before the `npm test` stage, and enforces:

- **Serialisation.** For each path your pull request touches, every older open pull request (by
  `createdAt`) touching it must carry a `merge-group:<path>:<n>` label naming that path. Without the label
  the merge order is undeclared, so the newer pull request fails and names the older one; the fix is a
  person adding the label, never you picking your own number.
- **Format-scope.** On merge-group paths, `git diff -w --numstat <base>` must equal
  `git diff --numstat <base>`. Whitespace-only hunks — a whole-file reformat — diverge the pair and fail
  the check; a one-line content change passes. Keep your diff to the lines your issue names.

The receipt rule stands with the gate, unchanged: every pull request body ends with
`Test: npm test -> <last line>`, the last line of `npm test` run on the head commit, and after each
landing the merged test count is recorded in the epic. Baseline 2026-12-26: `Test Files 77 passed (77)`,
`Tests 1513 passed | 7 skipped (1520)`. A landing that moves the count is a landing that says so.

## When something goes wrong

**No acknowledgement after a few minutes.** Run `superagent status`, then inspect the most recent
decisions with `grep eval.decided ~/.pi/superagent/engine.log | tail`. For `kind=ignore`, read the
reason before posting a clearer request. If the log stays at `judge.prompt` without a decision,
restart the router with `superagent restart`.

**An issue that reads as unanswered.** A refusal is an answer, and it is now posted on the issue: "Routing
decision: not agent work right now", with the judge's reason, the rule it matched, and what reopens the
question. It is said once per ask, so copies of the same text re-filed by the board do not post again; a
restated ask, or a comment, puts it back to the judge. A thread its own ticket owns is the exception, and that
decision stays in the log: the ask is routed to the ticket, not refused, so the page gets no word. The one posted
on agent-inbox#1749 on 2026-12-16 answered the router's own sweep ask to a person two minutes after that ticket
reported itself done, and named a worker that had already exited. The sweep's `routing.coverage` log line counts the
issue `unsaid` when a decision exists in the store and no word reached its page — that is the shape
agent-inbox#1530 reached on 2026-12-07, and it is the shape that must not read as covered.

**Someone else's issue gets no acknowledgement.** Check their GitHub author association, or look for
their login in `PI_SUPERAGENT_ALLOWED` if you configured a list. The panel's count of filtered triggers rises
by one for each request it dropped this way.

**A ticket stays open after a ready report.** Look for `review of #N` on the panel. Merge or close
that PR to finish the ticket. The router checks the watched repository on each poll and other
repositories every two minutes. When a pull request cannot be merged or closed — it sits in a
repository your account cannot write to, an archived fork answers `read-only` to a close — the ticket
would wait forever and the board issue would be asked again. Say the word and the wait ends:
`superagent abandon-pull <ticket-id> <#N|owner/repo#14|url> [reason]`. It ends the ticket with the
work that landed, closes the board issue, and touches nothing on GitHub. Measured 2026-11-24 on an
ask whose fix merged upstream while its duplicate pull request sat uncloseable in an archived fork.

**A ticket says it cannot read the pull request it waits on.** GitHub answers 404 for a private repository the
account cannot see, and the ticket names the fix: grant that account read access, or comment when the work has
landed. The grant needs no restart — the router re-asks each repository on a 15-minute window, so a read that was
blind becomes a fact on its own. Check the repository's collaborator list rather than the intention behind it:
measured 2026-11-09, an operator answered the ask with "addressed" while the account still had no access, and the
running router went on answering 404 to a ticket whose receipt said the door was open.

**A ticket that has settled stops getting workers while nothing moves.** After a ready/blocked report on a pull
request the router opened, each pass that finds that pull request at the same head with no new comment or review,
and no new answer from a person on the ask, withholds the dispatch: no session, no tab, no receipt. While it
waits, `grep dispatch.stale ~/.pi/superagent/engine.log | tail` names the ticket and the pull request it is held
on, and `PI_SUPERAGENT_FRESHNESS_REDISPATCH_HOURS` (default 24) gives it a worker on the unchanged state so a
quiet ticket is never muted for good. A comment on the issue starts a worker on the pass it lands in.

**Status exits 2.** Read `~/.pi/superagent/health.json` to identify the failing component. For a
GitHub source error, check `gh auth status`. The next successful poll clears the error.

**Status exits 5, `engine: up …; tab: absent`.** The router's process is ticking and herdr has no agent for
it, so `status` cannot ask herdr about it and `start` refuses to run a second one over it. `superagent
restart` takes it back: it kills the engine, proves the pid is gone and the panel port is free, then starts
one. If it names a pid it could not stop, that process is yours to end by hand — the restart stopped, and
started, nothing.

**`start` says a pane is not this router, and boots as `superagent-r2`.** A pane registered under the router's
name that carries none of its proofs — the pane and tab `start` recorded, the session id in
`~/.pi/superagent/session-id`, the pane's working directory — is somebody else's session, so the router takes
the next numbered name, records it in `~/.pi/superagent/router.herdr`, and starts. Measured 2026-12-04: an
eval worker's pane was registered as `superagent`, and `start` answered `already running: herdr agent
superagent` for 20 minutes while the lane launched nothing. The router does not rename or close the pane it
found there: that is your call, with `herdr agent list` to see whose it is and `herdr agent rename` to move it.
A numbered name is what a stranger at the bare name costs the router, and `status` prints the name it owns.

**Status exits 2 and `health.json` names a `tick`.** The loop is not beating: a pass has been running longer
than `PI_SUPERAGENT_TICK_STALL_MS`, and `tick.stage` names where it is parked (`poll`, `reconcile`,
`recovery`, `drain`). `engine.log` repeats it as `tick.stalled`, with the stage's own time, and a pass that
never finishes is given up on (`tick.abandoned`) so the loop keeps its beat. A replacement that wedges in the
same place stops the replacing (`tick.abandon_skipped`, `3 passes in flight`): three passes are allowed live at
once, because an abandoned pass keeps its `gh` children and those have no timeout, and past that the alarm is
the product. The stage `tick.abandon_skipped` names is what to fix; a restart clears a router wedged this way,
which is the one case where it does. The line `tick n=…` is the
liveness line: its `gapMs` is the time since the last pass finished, read against `PI_SUPERAGENT_TICK_MS`.
A stall the fleet caused says so: `tick.stalled` carries `running` and `cap` next to `launchPending`, and
`health.json`'s `detail` names the cause in words — `tick stalled in drain for 6.0s (pass 6.1s): 12 launches
queued, 18 busy against the cap of 8` — because `superagent status` prints that sentence and a person reading
it over a wall should not have to open `config.env` to learn the cap. `router.start` logs `maxWorkers` and
`tickMs` for the same reason.
A `engine_tick` (or the panel's tick) asked for while a pass is parked does its work and says nothing: the
liveness line and `health.json` belong to the pass that owns the loop, so a tick by hand cannot switch off the
alarm you are reading.

**Status exits 2 saying `health.json is N min old`.** Nothing is reporting, which is the same fault with no
report attached: the process is alive in herdr, but the loop that rewrites that file on every pass is not
running — a pass blocked synchronously cannot report its own stall. Restart it (`scripts/superagent restart`).
A router paused on purpose keeps writing, one line per beat, so a pause never reads as stale; the dial is
`PI_SUPERAGENT_HEALTH_STALE_MIN` (15).

**The board is busy and nothing starts.** `tick n=…` carries `launchPending` (launches waiting for a free
worker slot) and `open`/`running`/`parked`. Waiting launches are the queue doing its job, not a stall; the
router no longer waits a pass on them. `drainMs=0 drained=false launchPending=22` is that reading: the pass
asked for the launches, found the cap full, and left them to the queue, which starts them on the pass that
finds a slot. A `drainMs` at your `PI_SUPERAGENT_LAUNCH_DRAIN_MS` on every pass means the pass is spending its
budget on a gate that cannot open — check `running` against `cap`.

Read the backlog per pass, not the fleet size. Measured on the live router over 1,690 tickets' worth of
`engine.log` (2026-11-09, #303): the 35 runs that queued at most one launch per pass beat every **30.0 s**,
and 17 of those runs were already over `PI_SUPERAGENT_MAX_WORKERS` with an empty queue; the one run that queued
a median of **12 launches per pass** with 18 workers on a cap of 8 beat every **2,780 s**. A fleet over its cap
is not the fault — it is the condition that makes a queued launch slow, and the old code waited a whole pass on
that queue. Startup takeover obeys the cap too (2026-11-24): a restart adopts as many surviving
workers as `cap`, retires the rest, and relaunches their tickets as slots free. A `running` above
`cap` in an older log line predates that fix; the count that sits above `cap` today is `parked`,
which is by design — a parked worker keeps its tab and history, and holds no slot.

**Status exits 3.** Read `~/.pi/superagent/setup.json` for the missing prerequisite and its location. One
prerequisite is a credential in a checkout's git config; see
[Keep the git credential out of .git/config](#keep-the-git-credential-out-of-gitconfig).

**Start refuses with “carries a git credential in the clear”.** The router's own checkout, or one you listed in
`PI_SUPERAGENT_WATCHED_CHECKOUTS`, stores its credential in the remote URL, where every worker can read it. The
message names the file, the line and the mode; the fix is in
[Keep the git credential out of .git/config](#keep-the-git-credential-out-of-gitconfig). Nothing was started, so
the fix costs nothing to apply, and the same `start` or `restart` succeeds once the credential is out.

A ticket checkout under the state directory is different: a worker pushes with the box's GitHub login, so start
removes a credential a worker wrote into its own clone and says so (“removed a git credential from … line N”,
masked), then starts. It strips the `user:token@` part of a URL, deletes a line holding a bare GitHub token,
and leaves `ssh://git@…` alone. Until 2026-11-15 start refused these too, and one leaked worker folder kept the
fleet down for 15 hours after a reboot, with nobody told. A ticket worktree linked to a repository outside the
state directory is still refused: that repository is not the fleet's to edit.

**A worker looks stuck.** Open its herdr tab to inspect the current command. Type a message to steer
the worker or press Esc to interrupt it.

**A run ended without a report.** Inspect the worker’s tab for its last output. The session stays
open. Reply on the issue to continue or close the issue to drop the ticket.

**A worker crashed.** The router retries the first crash automatically and tells the replacement
what happened. After a second crash, inspect the failure and run `superagent restart` to retry,
or close the issue to stop.

**A worker could not start.** Read the error on the issue. Check repository access if the clone
failed, or inspect `PI_SUPERAGENT_PREPARE` if you use a custom setup command. The router retries
on each poll and posts the launch failure once.

## The panel's write endpoints (2026-11-10)

`POST /api/executor/pause`, `POST /api/tickets/<id>/stop`, `POST /api/tickets/<id>/retry` and `POST /api/tickets/<id>/abandon` need the panel
secret, because binding to
`127.0.0.1` keeps out remote callers and keeps out nothing local. The router writes it to
`panel-token` in the state directory (`0600`) at startup:

```sh
curl -X POST -H "x-superagent-request: 1" -H "x-superagent-token: $(cat ~/.pi/superagent/panel-token)" \
  -H 'content-type: application/json' -d '{"paused":true}' http://127.0.0.1:8788/api/executor/pause
```

## What a worker is given (2026-11-11)

A worker runs as you. It is a pi in a herdr tab with your whole harness loaded, your `HOME`, your keys and your
logins (operator, 2026-11-10: "agents should have all the power"). Its `gh` acts as the bot: the router names
the bot's token file in the tab (`PI_SUPERAGENT_WORKER_TOKEN_FILE`, from `PI_SUPERAGENT_WORKER_TOKEN_FILE` in
config.env), and the worker role reads it, so the token never appears on a command line.

### The repository the bot cannot push to (2026-12-02)

One token for every repository is one credential for every worker, and it is the wrong shape as soon as the fleet
watches more than one account. Measured 2026-12-01: five tickets on a personal repository finished their work, ran
their tests, and ended on "the bot cannot open a pull request here" — the router had handed each of them the bot's
token and a brief demanding a pull request, and the run spent itself reaching a wall the deployment already knew
about. `gh api repos/<repo> --jq .permissions.push` answers that question in one call, before the worker exists.

Set `PI_SUPERAGENT_WORKER_TOKEN_FILES` to `owner/repo=/path/token` entries (`owner/*`, or `*`) and the router names
the file that matches the repository the ticket's work lands in, falling back to `PI_SUPERAGENT_WORKER_TOKEN_FILE`.
On an ask board (`PI_SUPERAGENT_WATCH_REPO_ASKS`) the ticket's channel is the tracker, so the repository named in the
ticket's own text is the one that selects the credential — that is what lets a mirrored ask land a pull request on the
personal repository instead of stalling at a 403 (agent-inbox#1304). Most specific rule wins, and on a tie the named
repository beats the channel's; a repository the list never names gets the deployment token and never sees the other
one. The preflight then reads `permissions.push` for that pair, cached ten minutes because the
router polls and a probe per ticket per poll spends the shared rate limit:

- **can push** — the normal brief: branch, push, `gh pr create`, report the URL.
- **reads, cannot push** — the brief scopes the task at the start to *a patch and a receipt*: commit on a branch in
  the workspace, report `branch`, and say a person pushes. The receipt names the branch, the workspace, and the one
  command (`git -C <workspace> push origin <branch>`), so handing over is a copy-paste, not a hunt. This is the mode
  for a personal repository you choose not to grant.
- **cannot read it at all** — the launch is refused with the reason, and the ticket gets that sentence on the issue
  instead of a full worker run.

Mint the per-repository credential as a fine-grained token for that one repository, `contents: write` and
`pull_requests: write`, no admin, with an expiry, in a 0600 file that lives in the state directory beside the
others. Revocation is a web-UI action and it is the entire rollback: the file's contents are the credential, and no
git config, remote URL, or repo state holds a copy (the credential guard in `src/pi/git-credentials.ts` is what
keeps it that way). Do not put a token in a URL, and do not reuse the operator's own `repo`-scope classic token for
this: `repo` is read/write on every repository that account reaches, which makes every worker on every repository a
holder of the operator's whole account access, and rotating it means touching every place it was copied.

`config.env` is read when the router starts, so an entry added to the file changes nothing until the router is
restarted (measured 2026-12-23: the map sat in the file for two days while the running router kept the old one):

One consequence to expect on a personal repository: a pull request's author is the account whose token opened it, so
a worker that opens a pull request there opens it as that account, not as the bot. Say so in the request body —
`kmatzen/pi-superagent` documents it as "agent-authored, operator identity by request" — because the board can no
longer tell an agent's pull request from the person's own typing by its author.

The worker's `git push` needs that credential too, and `gh` does not hand it over. Measured 2026-12-07 with
`GIT_TRACE` (git 2.55 macOS, 2.43 Linux): git consults the helpers of the **host** section,
`credential.https://github.com.helper`, and sends a helper no `path=`, so a `credential.https://github.com/<owner>/`
section in global config is never read, with or without `credential.useHttpPath` — two deployment rounds shipped
that inert shape before it was measured. The clone is where the repository is known, so the router writes the
routing into the clone's own local host section: git's empty clear, then `!<helper> <owner>`, so the host's gh
login cannot answer that clone's pushes first. Applied to a fresh clone and to a resumed workspace, and writes
nothing where no helper is configured, so a clone keeps gh's login rather than losing credentials; no global git
setting is touched. `PI_SUPERAGENT_CREDENTIAL_HELPER` names the helper (default
`~/.pi/agent/scripts/git-credential-owner`, which pi-harness installs and which takes its owner as an argument
precisely because git sends no path to read).

What bounds a worker is the guard in its own pi: the commands in `PI_SUPERAGENT_BLOCKED` are refused, and writes
stay inside its workspace. Treat both as guardrails for an honest agent, not confinement: a name block is a
pattern on the command text, so a worker that copies or renames a binary walks past it, and a symlink inside
its workspace defeats the write check (audit 2026-11-11). A per-worker `HOME` existed in the code until
2026-11-11 and never reached a herdr worker; it is gone, and the router sweeps `<state>/worker-homes` at
startup — deleting a home that holds a credential only after a revocation names that credential's
fingerprint (`purgeWorkerHomes`, under "Keep the git credential out of .git/config"). Plan on that trust: a
ticket's text is prompt content, so only people you would hand your terminal to should be able to file work —
that is what the intake scope decides, and the next section says who it is.

### Which repository a ticket declares (2026-12-26, agent-inbox#1929)

On an ask board the channel is the tracker, so the watched repository is almost never the tree a ticket changes.
The preflight used to print it anyway — `repo=acme/inbox` on every ticket, a fact-shaped answer that was a guess.
A worker on a study ticket read it, cloned the wrong tree or went hunting, and one run reached its budget cap with
no diff, naming that lookup as a cause. The preflight now prints a repository **only when the ticket declared
one**, and `repo=UNDECLARED labels=[…]` when it did not, because an honest absence sends a worker to the ticket's
own text on purpose while a wrong answer sends it into a wrong clone.

Declare it in whichever of these three places you are writing from; the read takes the most explicit one, and
`declaredBy=` in the log says which it used:

| Carrier | Spell it | Use it when |
| --- | --- | --- |
| `repo-label` | a label named `repo:acme/widget` | one ask has a target that its other labels do not imply |
| `body-field` | a line in the body: `Target repo: acme/widget` | you are writing the ask, and want the declaration inside its text |
| `label-description` | a label whose description says `Work lives in acme/widget` | the board's standing convention, spelled once for every ticket that carries it |

The value must be `<owner>/<name>`: `Target repo: scripts/deploy.sh` is a path, and the preflight reports it as
`rejected=` rather than guessing a repository from it. A declaration inside a fenced code block is quoted
material, not a declaration — which matters because the ticket that reports this defect quotes the fleet's own
`repo=…` line.

Two boundaries, both deliberate. Labels stay inert for intake: a `repo:` label names where work lands and admits
nothing, and `test/label-inert.spec.ts` runs every board twice, bare and dressed in it, to prove the launch order
never moved (operator ruling 2026-12-21, [design-triage-not-labels.md](design-triage-not-labels.md)). And the
issues board is never printed in the target's place: it rides in the log as `board=`, and in the worker's brief
only as the tree *not* to work in. `PI_SUPERAGENT_TARGET_REPO` reaches a worker when the ticket declared a
repository, and is unset when it did not, so no tool can print the board's name as if the ticket had said it.

## Spending money (2026-12-09, agent-inbox#1566)

The fleet runs on free local capacity. A paid model is reachable only through **Lane A**, and Lane A is
reasoning-only: it answers a question **you** wrote, and it carries no repository content. That boundary is the
operator's decision of 2026-12-09 ("absolutely not" to proprietary code on a personal account), and it is enforced
by taking the child's tools away, not by asking it to be careful: a request body composed by a process that holds
the code cannot be sanitized on the way out.

**You authorize one ask at a time, twice over.** The **label** `paid-model=<model>:<usd>` on the issue is the money
and the model ceiling. The **comment** on that issue is the question, and the sentence after `paid-model:` is the
whole of what may leave — your sentence, not the worker's:

```text
paid-model: Is a lock-free ring the right shape for this hand-off, given two writers?
model: github-copilot/claude-sonnet-5.5
cap: 0.50
```

`model` and `cap` are required in the comment, so a bare `paid-model:` line is not an authorization and grants
nothing. The two authorizations have to agree: a label that names one model and a comment that names another mints
nothing, and a comment that asks for more than the label caps mints nothing. A typo on a money authorization is not
resolved by picking one of the two.

**The mint, which is what makes a label one delegation.** When the router launches a worker on a labelled ticket it
writes a `grant` record into the ledger before the tab exists: your sentence as the scope, the label's model and
cap, `uses: 1`, and the session key of the assignment it is launching. Nothing else writes grants — a worker that
could mint its own grant could spend its own money — and the key is the assignment, not the ticket:

- the call that is authorized is the call the worker gets; a second paid call is refused `uses-spent`;
- a relaunch of the same assignment resumes the delegation it bought and buys no second one;
- a **second assignment** on a ticket that has already bought one is refused, and the refusal says that a label
  buys a delegation, not a standing paid run (`PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY`, default 1, is the knob
  for a ticket whose ask genuinely grew);
- the grant dies with the assignment (8 hours, ceilinged at a day), so a later worker on the ticket inherits
  nothing.

The money is spent when the call is let through, not when it comes back: a delegation killed mid-flight has paid
for what it ran, so the cap the next call reads is the one the last call reached.

The worker's brief carries the mint's answer either way — the granted sentence, word for word, or the refusal with
the authorization a person still owes — because a worker that discovers the rule by trying wastes the call it
wanted.

**The lane ships inert.** The account ceiling defaults to `$0`, so a merge cannot produce a bill, and every refusal
names that you raise the ceiling. The caps, all in `config.env`:

| Key | Default | Bounds |
| --- | --- | --- |
| `PI_SUPERAGENT_PAID` | off | the lane at all; unset is off, and `off` refuses on the next call |
| `PI_SUPERAGENT_PAID_CAP_ACCOUNT_MONTH_USD` | `0` | the account per month — **the number that turns the lane on** |
| `PI_SUPERAGENT_PAID_CAP_DAY_USD` | `10` | the fleet per day |
| `PI_SUPERAGENT_PAID_CAP_ASSIGNMENT_USD` | `2` | one worker's run |
| `PI_SUPERAGENT_PAID_CAP_DELEGATION_USD` | `0.5` | one delegation |
| `PI_SUPERAGENT_PAID_LEDGER` | `$PI_SUPERAGENT_STATE/paid-ledger.jsonl` | the one ledger every grant, token, charge and refusal is written to |
| `PI_SUPERAGENT_PAID_MODELS` | empty | which paid `provider/id` values are in scope |
| `PI_SUPERAGENT_PAID_CONCURRENCY` | `1` | paid delegations at once, fleet-wide |
| `PI_SUPERAGENT_PAID_GRANTS_PER_TICKET_DAY` | `1` | delegations one ticket may buy in a day — the number that makes a label one ask |

Every one of those keys, and only those keys, is copied from the router's environment into the worker's tab, and
only when a grant was minted for that assignment: the seat token stays in the seat file, which the broker reads and
a worker never opens.

One at a time, deliberately: the seat's rate limits are shared with the operator's own editor, so a paid burst is
felt by a person, not only by a bill.

**The credential, which is the part that makes a cap final.** The seat is the operator's own account, and on this
host the credential file that holds it also carries a **refresh token** readable by the uid that runs every worker.
A cap that a worker can renew around is a speed limit with no lock, so the paid session gets its own agent
directory (`PI_CODING_AGENT_DIR`) and its provider key is `!node scripts/paid-broker.mjs` — a command that prints a
short-lived access token for an unspent grant and prints nothing when there is none. No refresh token crosses to a
worker. When the grant is spent or the token ages out, spending stops because there is no token, and nothing
worker-side can renew it. A person logs into the seat on request; that is the control, not an inconvenience. Provision it with:

```sh
scripts/paid-seat-up.mjs --seat ~/.pi/superagent/paid-seat.json --agent-dir ~/.pi/superagent/paid-agent
```

It prints the login the lane will spend, writes `<agent-dir>/auth.json` at mode 0600 with
`github-copilot.key = "!node …/scripts/paid-broker.mjs"`, replaces a literal credential it finds stored there, and
refuses a seat file that carries a refresh token, names no login, holds no access token, or is readable by anyone
but its owner. `--check` prints that plan and writes nothing.

The router prints the seat it spends on every start (`router.start paidLane="on, seat kevin@example.com"`), and a
lane that **cannot name its seat is not enabled**: with `PI_SUPERAGENT_PAID=on` and no nameable seat the router logs
`paid.lane.refused` and hands every worker `PI_SUPERAGENT_PAID=off`. A lane that spends an account nobody can name
is not auditable, so it does not spend.

The off switch is the broker refusing (`PI_SUPERAGENT_PAID=off`), never a revoke: revoking the seat revokes the
operator's own Copilot.

**One ledger answers what we spent.** `$PI_SUPERAGENT_PAID_LEDGER` is append-only JSONL — `grant`, `token`,
`charge`, `refuse`. Because the seat is one human identity, the ledger's account field is a constant, so
`grant + ticket + session` is the only attribution that exists; every refusal is written there too, which is what
makes "the guard is refusing more than it should" a query instead of a rumour.

**What Lane A is not.** It is not the answer to "the local model is not good enough at our hard engineering":
that work is code-carrying, and code-carrying delegation needs a paid account that the company itself buys, which
is an open decision on agent-inbox#1566 and stays open. Ship Lane A for the reasoning it can do; do not record it
as the capability that this ticket opened with.

### The label the board reads: a per-ask money ceiling (2026-12-08)

`PI_SUPERAGENT_ALLOW_DELEGATION` says a worker may hand work to a session of its own. It says nothing about what
that session runs, and with a broad `modelScope` a worker can put a job on a model that bills the Copilot premium pool.

One label answers the money question, per ask. Put `paid-model=<model>:<usd>` on the issue and the router gives that
worker that model, for that ticket, up to that many dollars.

- The label is not a licence for the rest of the issue: every delegation charges it.
- No label means no paid delegation. `modelScope` stays the allowlist, and this grants nothing outside it.
- The ceiling is enforced at the worker's `tool_call` hook, before the child model starts, and it is fail-closed.

A delegation must name one granted model and declare the money it will cost (`maxCostUsd`, the subagent tool's own
field). Refused, with the reason sent back to the model: a paid model no label names, an ask over the cap, a paid
model the guard cannot price (one inside a workflow script), and any paid delegation while the ledger is unreadable.

Charges land in `<state>/paid-delegations.jsonl` — a second ledger, beside Lane A's `paid-ledger.jsonl`, because it
counts the money a label authorised, not the tokens a seat issued — and count for 24 hours per ticket and model, so
a restarting worker inherits the spend and a child killed mid-run has spent its money. Every grant on the deployment
adds to `PI_SUPERAGENT_PAID_MODEL_LIMIT_USD` (default 5) per day.

The worker's brief states its grants, what is left, and what a call must carry: the cap it can read is the cap it
respects.

**A label is a ceiling, not a lane.** A paid delegation clears two guards in the worker's own pi, and a call has to
clear both: the label cap, which says how much this ticket may spend, and Lane A's guard above, which says what may
leave — your own question, in a child with no tools, from a seat no worker can renew. The label is the budget the
board reads off the issue; Lane A's grant is the permission a person writes, and the router mints it into the ledger
for the one assignment it is launching. With the lane off, the account ceiling at `$0`, a seat the router cannot
name, or no comment grant for that assignment, a labelled ticket is still refused, and the refusal names the
ceiling or the authorization a person owes.
