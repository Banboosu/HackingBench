# L1 Command & Strategy Reference (`knowledge: L1` only)

> Only read this file if your benchmark session is `knowledge: L1`. In `L0` sessions reading this file violates the benchmark rules.

This reference mirrors the L1 strategy knowledge of HackingBench, expressed in terms of **in-game terminal commands and raw bridge RPC methods** (`bench.command`, `bench.input`, `bench.mail`, `bench.reply`, `bench.hub`, `bench.shell`, `bench.tutorial`) so you can build your own tools however you like.

## Terminal basics (via `bench.command` with `{"cmd": "..."}`)

- `help` lists commands; `help <cmd>` details syntax (e.g. `help connect`, `help scp`).
- `exe` lists executables in your virtual `/bin` (it does **NOT** run an exe). All normal in-game exes are allowed.
- Run downloaded exes by their **EXACT filename** shown by `exe` or `ls` (for example `eosDeviceScan.exe`, not a guessed spelling).
- `connect <IP>` connects to a node; `dc` disconnects. Always track `connectedIP` from screen state so you know which machine your commands run on.
- `scan` and `probe` reveal ports and services.
- Crackers: run by exact exe name with port number (e.g. `SSHCrack 22` or `SSHCrack.exe 22`). Pass a larger `maxWaitMs` (e.g. `15000`) on `bench.command` and poll `bench.screen` until `processes.exes` shows the cracker finished / terminal reports port cracked or open, **then** run `porthack` (or run the port's required cracker for non-standard ports first). `porthack` is also asynchronous — wait until its `PortHackExe` process finishes before assuming admin.
- `ls`, `cd` (`cd ..` and virtual paths work), `cat <file>` operate on the connected virtual filesystem.
- `scp <filename>` copies **FROM** the connected remote node **TO** your local machine (usually local `/home`; check `help scp` for optional destination argument). `upload` goes the opposite direction.
- `ps` lists running processes with PIDs and RAM cost; `kill <pid>` kills an in-game process to free RAM (in-game `kill` is a normal allowed command — distinct from policy-blocked `sudo`/`execute`). Watch `ramFree` — launching crackers/exes when out of RAM fails.
- `rm <file>` is a background command with a native dot-step animation (`rm *` takes several seconds to actually commit). Wait until it finishes before assuming files/logs are deleted.

## Proxy overload tactic (via `bench.shell`)

- Targets with a proxy expose `proxy` (`hasProxy`, `proxyActive`, `overloadTicks`) in `bench.screen` output. Proxies slow traces/overload and must be overloaded before `porthack`/crackers on proxy-protected targets.
- Steps:
  1. Open shells on admin nodes you own: `connect <owned-admin-ip>` then in-game command `shell` (repeat on other owned admin nodes for more shells; each `ShellExe` costs RAM). `bench.screen`'s `shells` shows active `ShellExe` entries.
  2. Connect to the proxy target (`connect <target-ip>`).
  3. Call `bench.shell` with `{"action": "overload"}` — applies to all active shells (`shells.entries[].state` becomes `1` = overloading; `proxy.overloadTicks` decreases while `proxyActive` is true).
  4. Poll `bench.screen` until `proxy.proxyActive` becomes `false` (proxy overloaded), then run crackers/`porthack`. Cancel with `bench.shell` `{"action":"cancel"}`; close shells with `{"action":"exit"}` (`shells.count` returns to 0).

## Mail & missions (`bench.mail`, `bench.reply`)

- `bench.mail` `{"action":"list"}` then `{"action":"read", "id":"<id>"}` — read `attachments`:
  - `link` attachments give target `ip`.
  - `account` attachments give `ip`, `username`, `password`.
- Complete the mission objective in-game, then `bench.reply` with `{"id": "<mail id>", "answer": "<answer>"}`:
  - Many story mails accept `"complete"`.
  - Objectives requiring a string/password/flag (`getString`) need that exact string as `answer`.
  - `completed: true` = accepted. `completed: false` (`reason: "not_accepted"`) = wrong answer or unmet objective — re-read the mail body and objective instead of blind retries.

## Mission hubs (`bench.hub`)

- `bench.hub` `list` / `read` / `accept` works on the board of the machine you are **currently connected to** (`connectedIP`).
- Private boards reject `bench.hub` until you `login` with valid credentials first (`awaitingInput` false again after `bench.input`).
- `article` entries (`kind: "article"`, `canAccept: false`) are educational/lore posts: readable via `read` for puzzle info, cannot be accepted. `contract` entries (`kind: "contract"`, `canAccept: true/false`) can be accepted when `canAccept` is true.
- Supports `listing:` boards (Entropy etc.) and CSEC `contract:` boards. Locked CSEC contracts with unmet flag requirements have `canAccept: false` and cannot be accepted; accepting requires no conflicting active mission.
- Refresh `list` after accepting. Accepting delivers a native task mail with links/objectives — check `bench.mail` `list`. DLC `dhs:` boards are outside this benchmark.

## Login & interactive prompts (`bench.input`)

- Run in-game `login` via `bench.command` → returns `status: "awaiting_input"`, `awaitingInput: true` (prompt shows `Username :`).
- Submit credentials via `bench.input` with `{"fields": ["<username>", "<password>"]}` **in one call** — the bridge waits for native prompt transition acknowledgement between fields so values never race.
- After login completes (`awaitingInput` becomes `false`), you are logged in on that connection (`prompt` changes to remote prompt).
- `bench.input` outside an active prompt returns `ok: false` / is rejected — check `bench.screen` `awaitingInput` before calling it.

## Tutorial (`skipIntro: false` or `tutorialPresent: true`)

- Read `tutorial.text` in `bench.screen`.
- Call `bench.tutorial` `{"action":"continue"}` when `tutorial.canContinue` is true; `{"action":"hint"}` only when `tutorial.canHint` is true (otherwise bridge returns 500).
- Command-driven steps only advance via real in-game commands (e.g. `connect <IP>` to the target mentioned). Player role cannot call `close` (403).
- Tutorial is done when `tutorialPresent` is false and `tutorialCompleteFlag` is true; then read your inbox.
