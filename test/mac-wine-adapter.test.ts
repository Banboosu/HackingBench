import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { MAC_WINE, wineToHostPath } from "../tools/mac-wine/mac_wine_adapter.js";

function within(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

test("wineToHostPath maps Z:\\home\\user guest paths (mixed separators) under MAC_WINE and keeps saveRoot inside runDir", () => {
  const runDirWin = "Z:\\home\\user\\bench-runs\\run-123";
  const rawSaveRoot = "Z:\\home\\user\\bench-runs\\run-123\\documents\\MyDocuments/My Games/HacknetPathfinder/Accounts/";
  const hostSaveRoot = wineToHostPath(rawSaveRoot);
  const hostRunDir = wineToHostPath(runDirWin);

  assert.equal(hostRunDir, path.join(MAC_WINE, "bench-runs", "run-123"));
  assert.ok(hostSaveRoot.startsWith(hostRunDir + path.sep), `${hostSaveRoot} must be inside ${hostRunDir}`);
  assert.ok(within(hostRunDir, hostSaveRoot));
  assert.ok(within(path.join(hostRunDir, "documents"), hostSaveRoot));
  assert.equal(hostSaveRoot.includes("\\"), false);

  assert.equal(wineToHostPath("z:/home/user"), MAC_WINE);
  assert.equal(wineToHostPath("z:\\home\\user\\logs"), path.join(MAC_WINE, "logs"));
  const hostPath = path.join(MAC_WINE, "bench-runs", "run-123");
  assert.equal(wineToHostPath(hostPath), hostPath);
  assert.equal(wineToHostPath("C:\\outside\\path"), "C:\\outside\\path");
});

test("Wine prefix kernel flock rejects concurrent games and releases automatically even on SIGKILL", async (t) => {
  if (process.platform === "win32") return t.skip("launch_bench_game.py flock is POSIX-only");
  const macWine = path.join(process.cwd(), "runtime", "mac-wine");
  const toolsDir = path.join(macWine, "tools");
  const dir = await mkdtemp(path.join(tmpdir(), "hn-lock-test-"));
  const lockFile = path.join(dir, ".wineprefix.lock");

  const holderCode = [
    "import sys",
    "from pathlib import Path",
    `sys.path.insert(0, ${JSON.stringify(macWine)})`,
    `sys.path.insert(0, ${JSON.stringify(toolsDir)})`,
    "from launch_bench_game import acquire_prefix_lock",
    `fh = acquire_prefix_lock(Path(${JSON.stringify(lockFile)}))`,
    "print('LOCKED', flush=True)",
    "sys.stdin.read()",
  ].join("\n");

  const contenderCode = [
    "import sys",
    "from pathlib import Path",
    `sys.path.insert(0, ${JSON.stringify(toolsDir)})`,
    "from launch_bench_game import acquire_prefix_lock",
    "try:",
    `    fh = acquire_prefix_lock(Path(${JSON.stringify(lockFile)}))`,
    "    print('ACQUIRED')",
    "    fh.close()",
    "except RuntimeError as e:",
    "    print('DENIED:', str(e))",
    "    sys.exit(2)",
  ].join("\n");

  const runOnce = async () => {
    const { promise, resolve } = Promise.withResolvers<{ code: number | null; out: string }>();
    const p = spawn("python3", ["-c", contenderCode], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d: string) => { out += d; });
    p.stderr.on("data", (d: string) => { out += d; });
    p.on("close", (code) => resolve({ code, out }));
    return promise;
  };

  const holder = spawn("python3", ["-c", holderCode], { stdio: ["pipe", "pipe", "pipe"] });
  try {
    const locked = Promise.withResolvers<void>();
    holder.stdout.setEncoding("utf8");
    let buf = "";
    holder.stdout.on("data", (d: string) => {
      buf += d;
      if (buf.includes("LOCKED")) locked.resolve();
    });
    await locked.promise;

    // Second contender must fail immediately with lock-held RuntimeError while first is alive.
    const firstTry = await runOnce();
    assert.equal(firstTry.code, 2, `expected lock rejection, got: ${firstTry.out}`);
    assert.match(firstTry.out, /cannot run two games concurrently/);

    // SIGKILL holder: OS kernel must release flock with zero stale-lock cleanup needed.
    const exited = Promise.withResolvers<number | null>();
    holder.once("close", (code) => exited.resolve(code));
    holder.kill("SIGKILL");
    await exited.promise;

    const afterKill = await runOnce();
    assert.equal(afterKill.code, 0, `lock must be free after holder SIGKILL, got: ${afterKill.out}`);
    assert.match(afterKill.out, /ACQUIRED/);
  } finally {
    try { holder.kill("SIGKILL"); } catch { /* already gone */ }
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});
