# Claude Switcher

A Windows tray app that keeps several Claude accounts signed in, watches their 5-hour and weekly usage, and moves Claude Code work to the account with the most room before a limit interrupts it. The official Claude desktop app stays your main app; the switcher works alongside it.

> **Not affiliated with Anthropic.** This is an independent tool. It relies on undocumented parts of claude.ai and the Claude desktop app that may change at any time. Rotating accounts to get around usage limits may conflict with Anthropic's Consumer Terms; use it at your own discretion.

## Requirements

- Windows 10 or 11.
- The Claude desktop app (Microsoft Store or the standalone installer).
- [Claude Code](https://docs.claude.com/en/docs/claude-code) on `PATH` (`claude`).
- [Node.js](https://nodejs.org) on `PATH`: the account-handoff plugin's hooks run with `node`.
- [Git for Windows](https://git-scm.com/download/win): Claude Code needs Git Bash on Windows.

## Install

Download `Claude-Switcher-Setup-<version>.exe` from the Releases page and run it. You can choose the install folder, and whether to install for just you or for everyone on the PC. The installer adds a Start menu entry and a desktop shortcut; uninstall it from Windows Settings › Apps.

The installer isn't code-signed, so Windows SmartScreen may warn about an unknown publisher (*More info › Run anyway*).

After the first start:
1. *Add account* for each Claude account, and sign in to claude.ai (to read usage) and to Claude Code.
2. *Settings › Install the account-handoff plugin*, for limit switching in desktop windows and terminals the switcher opens.
3. Optionally, *Settings › Start Claude Switcher with Windows* (it starts in the tray).

## Data folder

Accounts, their Claude Code sign-ins, the desktop profiles, tasks and reports are kept in one folder:

1. `CLAUDE_SWITCHER_HOME`, if that environment variable is set;
2. otherwise the folder chosen in *Settings › App › Change…*, remembered in `%USERPROFILE%\.claude-switcher.json`;
3. otherwise `%USERPROFILE%\.claude-switcher`.

*Change…* moves the data to the new folder and restarts the switcher (close the desktop windows the switcher opened first); *Move to default location* moves it back. A move to another drive copies the data and recreates the folder links the switcher uses.

The default isn't under AppData on purpose: a program started from inside the Claude desktop app runs in the app's package, and Windows redirects its AppData writes into the app's private storage, where a switcher started from the Start menu can't see them and where they'd be wiped with the app. A data folder from an earlier version (`%APPDATA%\Claude Multi-Account`) is moved over on first start.

Uninstalling the app keeps the data folder. Delete it yourself to remove the accounts and sign-ins.

## Build from source

```powershell
cd switcher
npm install
npm start            # run it
npm test             # unit tests
npm run dist         # installer in dist\
```

Newer npm versions hold back install scripts until approved; `package.json` approves Electron's (it downloads the Electron runtime). Add `--hidden` to start in the tray only.

To start a source copy from the Start menu, and optionally with Windows:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\add-shortcut.ps1 -Startup
```

## What it does

- **Accounts.** Each account has its own claude.ai sign-in (used to read usage) and its own Claude Code login. Every account shares `~/.claude/projects`, so any account can resume any session with its full context.
- **Desktop app per account.** Each card has one button:
  - **Open in desktop app** opens the account in a desktop window of its own, run by the switcher (a separate profile, `--user-data-dir`). That window shows every local project and limit switching works there.
  - **Show in desktop app** replaces it when the account is already open anywhere, in its switcher window or in the app's main window. It only brings that window to the front; an account is never opened twice.

  The main window, the one the Start menu opens, stays the official app: whoever is signed in there, only that account's own sessions, and no limit switching. The switcher never opens, closes or writes to it. It only notices which account is signed in there (the **Logged in to Desktop** badge) so it doesn't open that account a second time while the main window is open.

  Before a switcher window opens, the switcher adds to its Code tab any sessions it is missing: from every desktop profile, every task, and conversations started in a plain terminal. It uses the same record format as the app's own *Import Claude Code CLI Sessions*, and titles are kept; scratch sessions go under *No folder*. Session files are shared (`~/.claude/projects`), so any account continues any session with its full context. A window that is already open picks up new sessions the next time it opens.
- **Overnight tasks.** *Tasks → New overnight task* runs Claude Code headless on the best account. The loop:
  1. Near the limit, the session is told to finish its step and write `HANDOFF.md` in the project root.
  2. The same session is then resumed on the next account, which reads that file and carries on.
  3. If every account is out, the task sleeps until the earliest reset.
  4. It stops when Claude ends with `TASK_COMPLETE`. It also stops when Claude asks questions twice in a row, when two turns in a row make no progress, or when it hits the hour, turn or switch caps.
  5. Each task gets a report: *Report*, or `%USERPROFILE%\.claude-switcher\reports`.
- **Sessions you run yourself.** Install the **account-handoff** plugin with *Settings › Install*. The wrap-up hook then runs in switcher desktop windows and in terminals the switcher opens (not in the main window or a terminal you opened yourself):
  - It recognizes the account by its signed-in email.
  - When that account nears its limit, the session writes `HANDOFF.md`.
  - The switcher continues it in the background on the best account (Tasks tab), and opens that account's switcher window if it isn't open anywhere.
  - A new session in that folder is told to read the handoff first.
  - `/handoff` writes one on demand.
- **Wrap-up states** (badges on an account card):
  - **wrapping up**: automatic, near the limit (95%, or on track to hit it within 10 minutes). Each switcher session on the account hands off at its next tool use or message. It ends when usage drops back; there is no Cancel.
  - **wrap-up requested · waiting for the current reply**: you pressed *Wrap up now*. The switcher only allows it while something on the account is running (a task, or a session in a switcher window or terminal). The session finishes its current reply, then writes `HANDOFF.md` before stopping. Messages typed into a switcher window on that account are not sent meanwhile.
  - **wrapping up · don't send messages**: the handoff is being written. Once the switcher has continued the session on another account, the flag clears and the card is back to normal. *Cancel wrap-up* stops a wrap-up that hasn't reached a session yet.

- **Claude in your editors.** Add VS Code-based editors (VS Code, Windsurf, Cursor, Antigravity, Trae, Qoder…) in *Settings › Claude in your editors*. *Login to IDE* on an account signs that editor's Claude Code extension in to the account: the switcher sets `CLAUDE_CONFIG_DIR` in the editor's `claudeCode.environmentVariables` setting to the account's Claude Code folder (nothing else in the settings file changes; the first original is kept as `settings.json.claude-switcher.bak`). A running editor is closed after you save your work, like clicking its X, and started again. *Use my normal sign-in* or *Delete* puts the extension back on your own Claude login.
- **The Claude Switcher extension.** The editor extension lives in its own project, [claude-switcher-extension](https://github.com/ahmadrifat/claude-switcher-extension), and is not part of this installer. Each editor in *Settings › Claude in your editors* shows the installed version; *Install* or *Update* downloads the newest `.vsix` from that project's releases and installs it with the editor's own installer. *Check for extension update* looks again (it also checks at each start).
- **Hand-off limits.** *Settings › When to hand off* has separate defaults for 5-hour and weekly usage. *Hand off at* on an account card overrides either one for that account; the account is also not chosen within 5 points of a limit.
- **Sign-ins.** Each account has two: *claude.ai* (lets the switcher read its usage) and *Claude Code* (used by tasks, terminals and editors). A card shows ✓ for each one that is done, and a *Sign in* button for one that is missing.
- **Projects.** The *Projects* tab lists every folder Claude Code has worked in, with its conversations (newest first; scratch sessions as *No folder*). Click a name to open the folder.
  - **Copy** packs a project with its conversations into a `<name>.claude-project` folder, for example on a portable drive. Dependency folders (`node_modules`, `.venv`, …) are left out unless you tick the box. The conversations travel along, including anything pasted into them.
  - **Add project** unpacks such a package into a folder you choose on this PC, and rewrites the folder path inside the conversations so they resume there. They appear in switcher desktop windows the next time one opens.
  - **Delete** permanently deletes the project folder and its conversations, after asking. It refuses drives, your user folder, system folders and Claude's own folders, and never deletes through a folder link.
- **Claude project data.** *Settings › Claude project data* moves `%USERPROFILE%\.claude` (conversations, history, plugins, settings) to another internal NTFS drive and leaves a link at the usual place, so Claude Code and the desktop app keep working unchanged. Close Claude while it moves. A move to another drive keeps the old copy until you delete it there; *Move to default location* moves it back.
- **Updates.** *Settings › About › Check for update* asks GitHub for the newest release; the installed app downloads and runs its installer (your data stays). It also checks quietly at each start.

## How the next account is chosen

An account is skipped if any of these apply:
- It is turned off, or signed out of Claude Code.
- It is at or above *Skip accounts above* (90%) in either window, or at its limit.
- You asked it to wrap up.
- It failed in the last 15 minutes.
- It is the account just left, until its 5-hour window resets.

The rest are scored as plan weight × the smaller of 5-hour room and weekly room:
- A 5-hour window close to resetting counts as nearly fresh.
- A weekly window resetting within 24 h gets +10%; within 48 h, +5%.
- An account that would last under 30 minutes at the task's burn rate is halved.
- Usage older than 20 minutes costs 10%.

Near-ties (within 5%) go to the account idle longest. *Order* pins a manual priority. Before switching, usage and the Claude Code login are re-checked.

Wrap-up starts at *Wrap up at* (95%), or when the burn rate leaves fewer than *minutes left* (10).

## Notes

- Usage comes from claude.ai's own usage endpoint (the one behind Settings › Usage), and live from Claude Code's `rate_limit_event` while a task runs. Neither is a public API, so either may change.
- Headless tasks can't write under `.claude/`: Claude Code treats that as a sensitive path that needs a person to approve it. That's why the handoff lives at `HANDOFF.md` in the project root.
- With *Work on a new git branch*, the task runs on `claude-switcher/<date>` and commits a checkpoint at each switch and at the end.
- The switcher reads the desktop app's session list and opens it with its own profiles (`--user-data-dir`). It was built against the Windows desktop app as of December 2026; an app update can change these details.

## Releasing

Push a tag like `v0.1.0`. The *Release* workflow runs the tests, builds the installer on Windows and attaches it to a GitHub release. *CI* runs the tests on every push and pull request.

## Licence

[MIT](LICENSE)
