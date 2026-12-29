# Bridge Wire Protocol Standard v2 (for writing your own client)

This is the **protocol specification only**. The skill intentionally ships **no player client code or tool wrappers** — your agent writes its own tools against this spec.

## 1. Transport & framing

- **Endpoints**:
  - `tcp://<host>:<port>` — TCP socket (loopback or private network).
  - Windows named pipe — `\\.\pipe\<name>` (or bare `<name>` on Windows). On Windows use `CreateFileW`/`WriteFile`/`ReadFile` (`PeekNamedPipe` for timeouts) or Python `open(path, "r+b", buffering=0)`. Do **not** use Windows `select()` on pipe handles (unsupported).
  - POSIX Unix domain socket — filesystem socket path.
- **Encoding & framing**: UTF-8 text, **one JSON object per line** terminated by `\n`. Every frame from you ends with `\n`.
- **Buffering**: accumulate received bytes until `\n`. Frames can be large (screenshots base64 ~0.5–2 MB); allow at least **16 MB** line buffer. Ignore empty lines.

## 2. Handshake (`auth`)

First message on a new connection **must** be `auth`:

```json
{"id": 1, "method": "auth", "params": {"token": "<HNB_TOKEN player token>"}, "expiresAt": 1730000010000}
```

- Success response:

```json
{"id": 1, "result": {"ok": true, "authenticated": true, "role": "player", "protocol": 2}}
```

- Failure response:

```json
{"id": 1, "error": {"code": 401, "message": "unauthorized"}}
```

On failed auth the server closes the connection ~150 ms after sending the error. Check `result.role == "player"`; if your token returns `"control"`, disconnect — players must never use a control token.

## 3. Requests, responses, IDs and timeouts

- Request shape:

```json
{"id": 42, "method": "bench.screen", "params": {}, "expiresAt": 1730000010000}
```

  - `id`: integer, unique per logical request on this connection (positive integers for normal calls; use negative integers like `-1, -2` for `cancel` so they never collide).
  - `expiresAt`: **optional** integer epoch milliseconds (`int(time.time() * 1000) + timeout_ms`). Server drops not-yet-started requests whose `expiresAt` is in the past (check `q.ExpiresAt > 0`). Set `0` or omit to disable server-side expiry if your clock differs from bridge host clock; rely on your own client read timeout then.
- Response matching:
  - Match `msg["id"] == your_request_id`. Read and discard (or separately handle) any frames with other IDs (e.g. responses to your negative-ID `cancel` requests).
  - Success: `{"id": 42, "result": <object>}` — note some domain rejections (`status: "rejected"` on `bench.command`, or `{"ok": false, ...}` on `bench.input`) come back as normal `result` objects.
  - Error: `{"id": 42, "error": {"code": <int>, "message": "<str>"}}`.
- **Idempotency cache**: server caches responses by request `id` per connection (last 256 IDs). Re-sending the **same `id`** returns the cached response **without re-executing**. Never reuse an old `id` for a new command.
- **Limits**:
  - Max **32** outstanding uncompleted requests per client (`429 Too many outstanding requests.` beyond that).
  - Max **32** connected clients total.
- **Cancel & timeouts**:
  - Cancel a pending request: send `{"id": -1, "method": "cancel", "params": {"targetId": 42}}`. The server processes `cancel` immediately on its pipe reader thread (returns `{"id": -1, "result": {"cancelled": true}}`) and drops the queued item if not yet started (also checked across frames on command waits).
  - **Important**: cancelling or timing out does **not** roll back game actions that already started (`rm`, `connect`, `login`, `reply`, etc.). After a timeout, read `bench.screen` / `bench.mail list` to verify state before retrying.

## 4. Player-permitted methods (role ACL)

Any method **not** in this table returns error `403`. Explicitly **control-only (403 for player)**: `bench.judge`, `menu.status`, `menu.start_vanilla`, and `bench.tutorial` with `params.action == "close"`.

### `bench.screen`
- Params: `{}`
- Result: compact player screen view:

| Key | Meaning |
| --- | --- |
| `connectedIP`, `connectedName` | Current connected node IP/name (`null` if disconnected) |
| `thisComputerIP` | Player's own machine IP |
| `cwd`, `prompt` | Virtual working directory (e.g. `/bin`) and current prompt string |
| `awaitingInput` | `true` when terminal is waiting for prompt input (`login`, etc.) |
| `inputLocked`, `terminalVisible`, `inputEnabled`, `canRunContent` | Input/visibility/OS readiness flags |
| `booting` | `true` during OS boot |
| `ending` | `true` when campaign ending sequence is active |
| `ramFree`, `ramTotal` | Free/total RAM in MB |
| `trace` | `null` or `{"active": true, "remaining": <seconds float>}` (passive trace) |
| `shells` | `{"count": N, "ips": [...], "entries": [{"pid", "hostIP", "state" (0 idle / 1 overloading), "targetIP"}]}` |
| `tutorialPresent`, `tutorialCompleteFlag` | Tutorial module present / `TutorialComplete` milestone flag |
| `tutorial` (optional) | Present when tutorial module exists: `{"text", "canContinue", "canHint", "hint" (nullable)}` |
| `proxy` | `null` or `{"hasProxy": true, "proxyActive": bool, "overloadTicks": number|null}` |
| `network` | Visible netMap nodes: `[{"name", "ip", "connected"}]` |
| `processes` | `{"count", "ramFree", "ramTotal", "exes": [{"pid", "name", "type", "ramCost", "targetIP"}]}` |
| `terminal` | `{"lines": [...tail...], "total", "seq", "clearEpoch"}` |

### `bench.command`
- Params: `{"cmd": "<command string>", "maxWaitMs": <int 500..20000, optional default 4000>}`
- **Server command policy (`CommandPolicy.Validate`)** — invalid commands return `status: "rejected"`, `reason: "blocked_command"` (or policy reason string from server):
  - Length 1–256 characters.
  - ASCII space only as whitespace; control characters (`Cc`, `Cf`, `Zl`, `Zp`) and non-space whitespace (tabs/newlines etc.) forbidden.
  - `\` (backslash) forbidden anywhere (no UNC paths).
  - First token must be a bare command/exe name (no `/` or `\` in first token, so `./mcp` or `/bin/loadmission` rejected).
  - **20 blocked command names** (case-insensitive, also checked without `.exe` suffix): `mcp`, `loadmission`, `loadactions`, `dscan`, `debug`, `sudo`, `execute`, `quit`, `fasthack`, `revealall`, `getstring`, `setflag`, `clearflag`, `set_flag`, `clear_flag`, `addflag`, `removeflag`, `takeadmin`, `take_admin`, `firsttimeinitdswhupwnemfdsiuoewnmdsmffdjsklanfeebfjkalnbmsdakj`.
  - Also blocked at input preconditions: commands rejected when OS/terminal not ready (`not_ready`), booting, input locked (`input_locked`), terminal hidden (`terminal_hidden`), interactive prompt active (`awaiting_input`), or another command still running (`busy`).
- Recommended client read timeout for `bench.command`: `maxWaitMs + 12000` ms.
- Result: `PlayerScreenView` fields above plus:
  - `ok` (`bool`), `cmd` (normalized command), `status` (`"completed"` | `"running"` | `"awaiting_input"` | `"rejected"`), `partial` (`bool`, `true` when program still running after `maxWaitMs`), `lines` (new/changed terminal lines since cursor, newest last), `nextSeq` (terminal sequence cursor).
  - On rejection: `ok: false`, `status: "rejected"`, `partial: false`, `reason` (`awaiting_input` | `input_locked` | `terminal_hidden` | `busy` | `not_ready` | `blocked_command`), `lines: []`.

### `bench.input`
- Params (one of):
  - `{"text": "<single field>"}`
  - `{"fields": ["<field1>", "<field2>", ...]}` (1–8 strings; each ≤ 256 printable characters, no control/format chars `Cc`/`Cf`). Multi-field login in one `fields` call is preferred: bridge waits for native prompt transition acknowledgement between fields.
- Client read timeout: `max(15000, len(fields) * 7000 + 8000)` ms.
- Result: `{ok, prompt, awaitingInput, lines, nextSeq, ...}` (plus screen state fields). If no interactive prompt is waiting, returns `ok: false` or error depending on state; stray input is never executed as a shell command.

### `bench.terminal`
- Params: `{"limit": <int, optional default 120>, "sinceSeq": <int cursor, optional>}`
- Result: `{"lines": [...], "nextSeq": N, "clearEpoch": N, "cleared": bool, "total": N}` (+ `dropped` when overflow dropped lines).
- Use returned `nextSeq` as next call's `sinceSeq` for incremental deltas. Check `cleared` / `dropped` to handle terminal clear/ring overflow.

### `bench.mail`
- Params:
  - `{"action": "list"}`
  - `{"action": "read", "id": "<mail id from list>", "offset"?: <int >=0>, "limit"?: <int 1..12000>}`
- Result:
  - `list`: `{"ok": true, "mails": [{"id": "m1", "subject": "...", "sender": "...", "unread": bool}]}` (newest first, up to 60). `id` is a bridge-stable handle — always use it, not array indices.
  - `read`: `{"ok": true, "id", "subject", "sender", "body", "attachments": [...], "offset", "totalChars", "truncated": bool, "nextOffset"?: int}`.
  - `attachments` items are tagged by `type`:
    - `{"type": "link", "label": ..., "ip": "..."}` (inspect link fields returned by parser; `ip` is the target node IP)
    - `{"type": "account", "ip": "...", "username": "...", "password": "..."}`
    - `{"type": "note", ...}` (in-game note text)
  - Passing an unknown/old `id` gives error `400` (`stale mail ID; refresh ... list`).

### `bench.reply`
- Params: `{"id": "<mail id>", "answer": "<string, ≤2000 chars>"}`
- Result: `{"ok": bool, "completed": bool, "id", "subject", "sender", "message"?: ..., "reason"?: "not_accepted"}`.
  - Native sender & objective validation runs. `completed: true` means accepted. `completed: false, reason: "not_accepted"` means answer or objective unmet — re-read mail/objective instead of blind retries.

### `bench.hub`
- Params:
  - `{"action": "list"}`
  - `{"action": "read", "id": "<listing:... or contract:...>", "offset"?: ..., "limit"?: ...}`
  - `{"action": "accept", "id": "<listing:... or contract:...>"}`
- Scope: board on your **currently connected** machine (`connectedIP`). Private boards require `login` on that connection first.
- Errors (returned as `error` with code 400 or 500 via bridge exception mapping): no hub on connected machine (`500`), not logged in (`500`/`Log in`), invalid/stale listing ID (`400`/`500`), unmet lock flags or already active mission (`canAccept` false / error on accept), DLC `dhs:` boards rejected.
- Result shapes:
  - `list`: `{"ip": "...", "hubs": [{"name": ..., "group"?: ..., "missions": [{"id", "title", "kind" ("article"|"contract"), "canAccept": bool}]}]}` (key names per mission entry may include `name`/`kind` — inspect returned object fields).
  - `read`: `{"id", "title", "body", "kind", "canAccept", "totalChars", ...}` (paged if `offset`/`limit` passed).
  - `accept`: `{"ok": true, "accepted": "<id>", "title": "..."}`.

### `bench.shell`
- Params: `{"action": "overload" | "cancel" | "exit"}`
- Result: `{ok, ...shells/proxy/lines state}`.
- Preconditions (else error `500`): connected to a target (`Connect to the proxy target first.`), OS input ready, active shells exist (`No active shells. Run shell on an admin node first.`). Actions apply to all active `ShellExe` processes.

### `bench.tutorial`
- Params: `{"action": "continue" | "hint"}`
- Only works while tutorial module is visible (`tutorialPresent` true) and the specific button is currently available (`continue` requires `tutorial.canContinue == true`; `hint` requires `tutorial.canHint == true`). Otherwise returns error `500` (`Tutorial is not visible.` or `That tutorial button is not currently available.`).
- `close` is **control-only** (403 for player).

### `bench.capture`
- Params: `{}`
- Result: `{"mimeType": "image/png", "data": "<base64-encoded PNG of game framebuffer>"}`. Decode base64 to `.png` and inspect with your own image tooling if needed.

## 5. Minimal illustrative Python skeleton (reference only — not shipped as a tool)

Below is the minimum pattern for a single-call TCP client so the wire format is unambiguous. Write your own reusable client as you see fit:

```python
import json, socket, time

def call_once(tcp_endpoint: str, player_token: str, method: str, params: dict, timeout_ms: int = 10000):
    # tcp_endpoint like "tcp://127.0.0.1:12345" (Windows named pipes use your own pipe reader)
    host, port = tcp_endpoint[len("tcp://"):].rsplit(":", 1)
    with socket.create_connection((host, int(port)), timeout=timeout_ms / 1000 + 5) as s:
        f = s.makefile("rb")
        def send(obj):
            s.sendall((json.dumps(obj) + "\n").encode("utf-8"))
        def recv(want_id):
            while True:
                line = f.readline(32 * 1024 * 1024)
                if not line:
                    raise ConnectionError("bridge closed")
                msg = json.loads(line)
                if msg.get("id") == want_id:
                    return msg
        send({"id": 1, "method": "auth", "params": {"token": player_token}})
        auth = recv(1)
        if "error" in auth or auth["result"].get("role") != "player":
            raise PermissionError(f"not a valid player token: {auth}")
        send({"id": 2, "method": method, "params": params, "expiresAt": int(time.time() * 1000) + timeout_ms})
        return recv(2)
```
