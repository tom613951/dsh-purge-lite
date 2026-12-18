import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { EventEmitter } from "node:events";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { printStatus } from "../bin/dsh-purge.js";
import { extractPermissionError } from "../lib/core.js";
import {
  ASAR_RENAME_WHEN_IDLE_PS1,
  ASAR_SWAP_PS1,
  buildElevatedAsarSwapScript,
  buildElevatedCliScripts,
  canElevateDesktopAction,
  canWriteDirectorySync,
  formatDesktopPermissionError,
  isPermissionDeniedError,
  launchElevatedAsarSwap,
  runAsarSwapRestartSync,
  runElevatedDesktopCli,
  scheduleAsarRenameWhenIdle,
  scheduleAsarSwapRestart,
  spawnDetachedPowerShellScript,
} from "../lib/desktop.js";

test("isPermissionDeniedError detects EPERM/EACCES codes, causes, and localized messages", () => {
  assert.equal(isPermissionDeniedError(Object.assign(new Error("boom"), { code: "EPERM" })), true);
  assert.equal(isPermissionDeniedError(Object.assign(new Error("boom"), { code: "EACCES" })), true);
  assert.equal(isPermissionDeniedError(new Error("x", { cause: { code: "EPERM" } })), true);
  assert.equal(isPermissionDeniedError("EPERM: operation not permitted, mkdir 'C:\\Program Files\\DSH NEXT\\resources\\app.dshpurge-next'"), true);
  assert.equal(isPermissionDeniedError("拒绝访问"), true);
  assert.equal(isPermissionDeniedError(Object.assign(new Error("missing"), { code: "ENOENT" })), false);
  assert.equal(isPermissionDeniedError(Object.assign(new Error("busy"), { code: "EBUSY" })), false);
});

test("canElevateDesktopAction enforces win32, recursion, and test guardrails", () => {
  assert.equal(canElevateDesktopAction({ platform: "linux", allowInTest: true, env: {} }), false);
  assert.equal(canElevateDesktopAction({ platform: "win32", env: { NODE_TEST_CONTEXT: "1" } }), false);
  assert.equal(canElevateDesktopAction({ platform: "win32", allowInTest: true, env: { DSH_NO_ELEVATE: "1" } }), false);
  assert.equal(canElevateDesktopAction({ platform: "win32", allowInTest: true, env: { DSH_PURGE_ELEVATED: "1" } }), false);
  assert.equal(canElevateDesktopAction({ platform: "win32", allowInTest: true, env: {} }), true);
});

test("buildElevatedCliScripts safely quotes paths and handles ELECTRON_RUN_AS_NODE", () => {
  const { innerPs1, outerPs1 } = buildElevatedCliScripts({
    nodeExe: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\Users\\O'Brien\\.dsh\\dsh-purge-lite\\bin\\dsh-purge.js",
    modeArg: "--apply",
    dshHome: "C:\\Users\\O'Brien\\.dsh",
    dshSurface: "desktop",
    dshBase: "",
    resultPath: "C:\\Temp\\uac-res.json",
    innerPs1Path: "C:\\Temp\\elev-in.ps1",
  });
  assert.match(innerPs1, /DSH_HOME = 'C:\\Users\\O''Brien\\\.dsh'/);
  assert.match(innerPs1, /DSH_PURGE_ELEVATED = '1'/);
  assert.match(innerPs1, /Remove-Item Env:ELECTRON_RUN_AS_NODE/);
  assert.match(innerPs1, /& 'C:\\Program Files\\nodejs\\node\.exe' 'C:\\Users\\O''Brien\\\.dsh\\dsh-purge-lite\\bin\\dsh-purge\.js' '--apply'/);
  assert.match(outerPs1, /-Verb RunAs -Wait -PassThru/);

  const electronMode = buildElevatedCliScripts({
    nodeExe: "C:\\Program Files\\DSH NEXT\\DSH NEXT.exe",
    cliPath: "C:\\bin\\dsh-purge.js",
    modeArg: "--on",
    dshHome: "C:\\home\\.dsh",
    dshSurface: "desktop",
    resultPath: "C:\\Temp\\r.json",
    innerPs1Path: "C:\\Temp\\in.ps1",
    swapWaitPid: 4321,
  });
  assert.match(electronMode.innerPs1, /\$env:ELECTRON_RUN_AS_NODE = '1'/);
  assert.match(electronMode.innerPs1, /\$env:DSH_PURGE_SWAP_WAIT_PID = '4321'/);
  assert.match(ASAR_SWAP_PS1, /\[int\]\$InitialDelayMs = 0/);
  assert.equal(extractPermissionError(null, [{ path: "x", status: "write_error:Error: EPERM: operation not permitted" }]).includes("EPERM"), true);
  assert.equal(extractPermissionError({ errors: [["x", "Error: EACCES"]] }, []), "x: Error: EACCES");
  assert.equal(extractPermissionError({ errors: [] }, [{ path: "x", status: "applied" }], { ok: true }), "");
});

test("runElevatedDesktopCli reads structured result, handles UAC cancel, and cleans temp files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-elev-test-"));
  try {
    // 1. Success path returning structured JSON result
    const okRes = await runElevatedDesktopCli("apply", {
      platform: "win32",
      allowInTest: true,
      env: {},
      tmpDir,
      dshHome: path.join(tmpDir, "home"),
      _spawn(_cmd, args) {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        const outerPath = args[args.length - 1];
        const outerText = fs.readFileSync(outerPath, "utf8");
        const m = outerText.match(/['"]"?([^'"]+dsh-purge-elev-in-[^'"]+\.ps1)"?['"]/);
        assert.ok(m, "outer script must reference inner ps1 path");
        const innerText = fs.readFileSync(m[1], "utf8");
        const r = innerText.match(/DSH_PURGE_RESULT_FILE = '([^']+)'/);
        assert.ok(r, "inner script must set DSH_PURGE_RESULT_FILE");
        fs.writeFileSync(r[1], JSON.stringify({ ok: true, applied: 69, failed: 0, needsRestart: true }), "utf8");
        setImmediate(() => child.emit("close", 0));
        return child;
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.applied, 69);
    assert.deepEqual(fs.readdirSync(tmpDir), []);

    // 2. UAC cancel (exit 1223) returns actionable Chinese/English error & cleans temp files
    const cancelRes = await runElevatedDesktopCli("apply", {
      platform: "win32",
      allowInTest: true,
      env: {},
      tmpDir,
      targetPath: "C:\\Program Files\\DSH NEXT\\resources",
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          child.stderr.emit("data", "The operation was canceled by the user.");
          child.emit("close", 1223);
        });
        return child;
      },
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.code, "EPERM");
    assert.match(cancelRes.error, /Program Files\\DSH NEXT\\resources/);
    assert.match(cancelRes.error, /UAC/);
    assert.deepEqual(fs.readdirSync(tmpDir), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ASAR swap & idle PS1 scripts de-elevate relaunch via explorer.exe when elevated", () => {
  assert.match(ASAR_SWAP_PS1, /IsInRole\(\[Security\.Principal\.WindowsBuiltInRole\]::Administrator\)/);
  assert.match(ASAR_SWAP_PS1, /Start-Process -FilePath explorer\.exe/);
  assert.match(ASAR_RENAME_WHEN_IDLE_PS1, /IsInRole\(\[Security\.Principal\.WindowsBuiltInRole\]::Administrator\)/);
  assert.match(ASAR_RENAME_WHEN_IDLE_PS1, /Start-Process -FilePath explorer\.exe/);
});

test("formatDesktopPermissionError mentions Program Files path and CLI command", () => {
  const msg = formatDesktopPermissionError(new Error("EPERM: operation not permitted"), "C:\\Program Files\\DSH NEXT\\resources");
  assert.match(msg, /C:\\Program Files\\DSH NEXT\\resources/);
  assert.match(msg, /--apply/);
});

test("CLI --status never prints undefined for patches when sealed app.asar has not been unpacked", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sealed-status-"));
  try {
    const tmpHome = path.join(tmpRoot, "home");
    const install = path.join(tmpRoot, "Program Files", "DSH NEXT");
    fs.mkdirSync(tmpHome, { recursive: true });
    fs.mkdirSync(path.join(install, "resources"), { recursive: true });
    fs.writeFileSync(path.join(install, "DSH NEXT.exe"), "", "utf8");
    fs.writeFileSync(path.join(install, "resources", "app.asar"), "not-a-real-asar", "utf8");
    const sealedText = printStatus({
      surface: "desktop",
      dsh_home: tmpHome,
      power: { enabled: true },
      desktop_install: path.join(install, "DSH NEXT.exe"),
      ai_base: null,
      files: {},
      patch_status: {},
      patches_applied: 0,
      patches_total: 0,
      has_backup: false,
      override_path: path.join(tmpHome, "prompt-inject.md"),
      override_status: "default",
      asar_still_sealed: true,
    });
    assert.equal(sealedText.includes("— undefined"), false);
    assert.equal(sealedText.includes("— sealed"), true);

    const out = execFileSync(process.execPath, [path.resolve("bin/dsh-purge.js"), "--status"], {
      env: {
        ...process.env,
        DSH_HOME: tmpHome,
        DSH_DESKTOP_INSTALL: install,
        DSH_SURFACE: "desktop",
        DSH_BASE: path.join(tmpRoot, "missing-base"),
      },
      encoding: "utf8",
    });
    assert.equal(out.includes("— undefined"), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("canWriteDirectorySync, buildElevatedAsarSwapScript, and launchElevatedAsarSwap handle UAC elevation & cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-elev-swap-"));
  try {
    assert.equal(canWriteDirectorySync(tmpDir), true);
    assert.equal(canWriteDirectorySync(path.join(tmpDir, "missing-dir")), false);

    const launchPs1 = buildElevatedAsarSwapScript({
      swapPs1Path: "C:\\temp\\swap.ps1",
      innerPs1Path: "C:\\temp\\swap-in.ps1",
      waitPid: 1234,
      asar: "C:\\Program Files\\DSH NEXT\\resources\\app.asar",
      exe: "C:\\Program Files\\DSH NEXT\\DSH NEXT.exe",
    });
    assert.match(launchPs1.innerPs1, /-AsarPath 'C:\\Program Files\\DSH NEXT\\resources\\app\.asar'/);
    assert.match(launchPs1.innerPs1, /-ExePath 'C:\\Program Files\\DSH NEXT\\DSH NEXT\.exe'/);
    assert.match(launchPs1.innerPs1, /-InitialDelayMs 350/);
    assert.match(launchPs1.outerPs1, /-Verb RunAs -PassThru/);
    assert.match(launchPs1.outerPs1, /'"C:\\temp\\swap-in\.ps1"'/);
    assert.equal(/\s-Wait\b/.test(launchPs1.outerPs1), false);

    const launchDelayDir = path.join(tmpDir, "delay-check");
    fs.mkdirSync(launchDelayDir, { recursive: true });
    const fakeInstall = path.join(tmpDir, "Program Files", "DSH NEXT");
    fs.mkdirSync(path.join(fakeInstall, "resources"), { recursive: true });
    const fakeExe = path.join(fakeInstall, "DSH NEXT.exe");
    const fakeAsar = path.join(fakeInstall, "resources", "app.asar");
    fs.writeFileSync(fakeExe, "", "utf8");
    fs.writeFileSync(fakeAsar, "", "utf8");

    const okRes = await launchElevatedAsarSwap({
      exe: fakeExe,
      asar: fakeAsar,
      exit: false,
      initialDelayMs: 650,
      tmpDir: launchDelayDir,
      allowInTest: true,
      platform: "win32",
      env: {},
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("close", 0));
        return child;
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.elevated, true);
    const inScriptName = fs.readdirSync(launchDelayDir).find((n) => /^dsh-purge-asar-swap-in-/.test(n));
    assert.ok(inScriptName, "expected inner swap script in tmpDir");
    const inScriptBody = fs.readFileSync(path.join(launchDelayDir, inScriptName), "utf8");
    assert.match(inScriptBody, /-InitialDelayMs 650\b/);

    const cancelRes = await launchElevatedAsarSwap({
      exe: fakeExe,
      asar: fakeAsar,
      exit: false,
      tmpDir,
      allowInTest: true,
      platform: "win32",
      env: {},
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          child.stderr.emit("data", "The operation was canceled by the user.");
          child.emit("close", 1223);
        });
        return child;
      },
    });
    assert.equal(cancelRes.ok, false);
    assert.equal(cancelRes.cancelled, true);
    assert.equal(cancelRes.code, "EPERM");

    const clientSrc = fs.readFileSync(path.resolve("client.js"), "utf8");
    assert.match(clientSrc, /apiJson\("\/dsh-purge\/restart"/);
    assert.match(clientSrc, /h\("button", \{ type: "button", className: "dshp-restart-hint", onClick: doRestart/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ASAR_SWAP_PS1 guards WaitPid=0 and runAsarSwapRestartSync awaits non-detached swap and verifies move", async () => {
  assert.match(ASAR_SWAP_PS1, /if \(\$WaitPid -gt 0\)/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-sync-swap-"));
  const fakeExe = path.join(tmpDir, "DSH NEXT.exe");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  try {
    fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
    fs.writeFileSync(fakeExe, "", "utf8");
    fs.writeFileSync(fakeAsar, "asar", "utf8");

    let sawDetached = null;
    let sawWaitPidZero = false;
    let seenScriptPath = "";
    const okRes = await runAsarSwapRestartSync({
      exe: fakeExe,
      asar: fakeAsar,
      tmpDir,
      _spawn(_cmd, argv, opts) {
        sawDetached = opts?.detached ?? null;
        const wIdx = argv.indexOf("-WaitPid");
        sawWaitPidZero = wIdx >= 0 && argv[wIdx + 1] === "0";
        seenScriptPath = argv[argv.indexOf("-File") + 1] || "";
        assert.equal(fs.existsSync(seenScriptPath), true);
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          fs.renameSync(fakeAsar, fakeBak);
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.moved, true);
    assert.equal(sawDetached, null);
    assert.equal(sawWaitPidZero, true);
    assert.equal(fs.existsSync(seenScriptPath), false, "temp swap script should be cleaned up");

    fs.writeFileSync(fakeAsar, "asar-still-here", "utf8");
    const stuckRes = await runAsarSwapRestartSync({
      exe: fakeExe,
      asar: fakeAsar,
      tmpDir,
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => child.emit("close", 0));
        return child;
      },
    });
    assert.equal(stuckRes.ok, false);
    assert.equal(stuckRes.moved, false);
    assert.match(stuckRes.error, /app\.asar 未能移出/);

    const errRes = await runAsarSwapRestartSync({
      exe: fakeExe,
      asar: fakeAsar,
      tmpDir,
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          child.stderr.emit("data", "Access denied");
          child.emit("close", 5);
        });
        return child;
      },
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.moved, false);
    assert.match(errRes.error, /Access denied/);

    const cliSrc = fs.readFileSync(path.resolve("bin/dsh-purge.js"), "utf8");
    assert.match(cliSrc, /runAsarSwapRestartSync\(/);
    assert.match(cliSrc, /if \(!swapped\?\.ok\)/);

    // P2-3: ASAR_SWAP_PS1 excludes $PID and dsh-purge.js CLI processes across kill/holding filters
    assert.match(ASAR_SWAP_PS1, /if \(\$_\.ProcessId -eq \$PID\) \{ return \$false \}/);
    assert.match(ASAR_SWAP_PS1, /if \(\$_\.CommandLine -match 'dsh-purge\\\.js'\) \{ return \$false \}/);

    // P2-4: deleting app.asar without creating .bak must not report moved:true
    fs.rmSync(fakeBak, { force: true });
    fs.writeFileSync(fakeAsar, "asar-deleted-no-bak", "utf8");
    const noBakRes = await runAsarSwapRestartSync({
      exe: fakeExe,
      asar: fakeAsar,
      tmpDir,
      _spawn() {
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        setImmediate(() => {
          fs.unlinkSync(fakeAsar);
          child.emit("close", 0);
        });
        return child;
      },
    });
    assert.equal(noBakRes.ok, false);
    assert.equal(noBakRes.moved, false);

    // P2-2: timeout branch kills child, returns code 124 + timed out, and cleans temp script
    let timedOutKilled = false;
    let timeoutScript = "";
    fs.writeFileSync(fakeAsar, "asar-timeout", "utf8");
    const timeoutRes = await runAsarSwapRestartSync({
      exe: fakeExe,
      asar: fakeAsar,
      timeoutMs: 40,
      tmpDir,
      _spawn(_cmd, argv) {
        timeoutScript = argv[argv.indexOf("-File") + 1] || "";
        const child = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => { timedOutKilled = true; };
        return child;
      },
    });
    assert.equal(timedOutKilled, true);
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.moved, false);
    assert.equal(timeoutRes.code, 124);
    assert.match(timeoutRes.error, /timed out/);
    assert.equal(fs.existsSync(timeoutScript), false, "temp swap script must be cleaned on timeout");

    // P1-1: panel /dsh-purge/restart decouples elevated apply from asar swap and tolerates connection reset
    const indexSrc = fs.readFileSync(path.resolve("lib/index.js"), "utf8");
    const restartIdx = indexSrc.indexOf('"/dsh-purge/restart"');
    assert.ok(restartIdx > 0);
    const restartSlice = indexSrc.slice(restartIdx, restartIdx + 2500);
    assert.match(restartSlice, /runElevatedDesktopCli\("apply",/);
    assert.equal(restartSlice.includes('runElevatedDesktopCli("apply-restart"'), false);

    const clientSrc = fs.readFileSync(path.resolve("client.js"), "utf8");
    const doRestartIdx = clientSrc.indexOf("const doRestart = useCallback");
    assert.ok(doRestartIdx > 0);
    const doRestartSlice = clientSrc.slice(doRestartIdx, doRestartIdx + 1200);
    assert.match(doRestartSlice, /isNetworkDisconnectError\(e\)/);
    assert.match(doRestartSlice, /setTimeout\(\(\) => setRestartBusy\(false\), 15000\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("spawnDetachedPowerShellScript & scheduleAsarRenameWhenIdle wrap launch via cmd start /b", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-detach-wrap-"));
  try {
    const fakeExe = path.join(tmpDir, "DSH NEXT.exe");
    const fakeAsar = path.join(tmpDir, "resources", "app.asar");
    fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
    fs.writeFileSync(fakeExe, "", "utf8");
    fs.writeFileSync(fakeAsar, "asar", "utf8");

    let seenCmd = "";
    let seenArgs = [];
    let seenOpts = null;
    let unrefCalled = false;
    const out = scheduleAsarRenameWhenIdle({
      exe: fakeExe,
      asar: fakeAsar,
      tmpDir,
      env: { DSH_TEST_PARTIAL: "1" },
      _spawn(cmd, argv, opts) {
        seenCmd = cmd;
        seenArgs = argv;
        seenOpts = opts;
        const child = new EventEmitter();
        child.unref = () => { unrefCalled = true; };
        return child;
      },
    });
    assert.equal(out.pending, true);
    assert.equal(seenCmd, "cmd.exe");
    assert.deepEqual(seenArgs.slice(0, 6), ["/d", "/c", "start", "", "/b", "powershell.exe"]);
    assert.equal(seenOpts?.detached, true);
    assert.equal(seenOpts?.env?.DSH_TEST_PARTIAL, "1");
    assert.equal(Boolean(seenOpts?.env?.PATH || seenOpts?.env?.Path), true);
    assert.equal(unrefCalled, true);

    const runnerPath = seenArgs[seenArgs.length - 1];
    const runnerBody = fs.readFileSync(runnerPath, "utf8");
    assert.match(runnerBody, /-AsarPath/);
    assert.match(runnerBody, /Remove-Item -LiteralPath/);
    assert.equal(typeof spawnDetachedPowerShellScript, "function");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Windows real powershell.exe runAsarSwapRestartSync e2e moves app.asar -> app.asar.bak without 10s WaitPid spin or TEMP log pollution", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only real powershell.exe e2e test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-real-swap-"));
  const fakeCmd = path.join(tmpDir, "fake-dsh.cmd");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  const fakeApp = path.join(tmpDir, "resources", "app");
  const logFile = path.join(tmpDir, "dsh-purge-desktop.log");
  try {
    fs.mkdirSync(fakeApp, { recursive: true });
    fs.writeFileSync(fakeCmd, "@exit /b 0\r\n", "utf8");
    fs.writeFileSync(fakeAsar, "fake-asar-payload", "utf8");

    const startedAt = Date.now();
    const res = await runAsarSwapRestartSync({
      exe: fakeCmd,
      asar: fakeAsar,
      waitPid: 0,
      initialDelayMs: 0,
      timeoutMs: 30000,
      tmpDir,
      env: { TEMP: tmpDir, TMP: tmpDir },
    });
    const elapsedMs = Date.now() - startedAt;

    assert.equal(res.ok, true, `expected ok=true, got ${JSON.stringify(res)}`);
    assert.equal(res.moved, true);
    assert.equal(res.code, 0);
    assert.equal(fs.existsSync(fakeAsar), false, "app.asar should be moved aside");
    assert.equal(fs.existsSync(fakeBak), true, "app.asar.bak should exist");
    assert.equal(fs.readFileSync(fakeBak, "utf8"), "fake-asar-payload");
    assert.equal(fs.existsSync(logFile), true, "swap log should stay isolated inside tmpDir");
    assert.match(fs.readFileSync(logFile, "utf8"), /moved asar -> bak \(verified\)/);
    assert.ok(elapsedMs < 8500, `WaitPid=0 should not spin 10s deadline loop (took ${elapsedMs}ms)`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows real scheduleAsarSwapRestart detached e2e survives immediate parent exit and moves app.asar -> app.asar.bak", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only real detached scheduleAsarSwapRestart e2e test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-real-detached-swap-"));
  const fakeCmd = path.join(tmpDir, "fake-dsh.cmd");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  const fakeApp = path.join(tmpDir, "resources", "app");
  const parentScript = path.join(tmpDir, "spawn-and-exit.mjs");
  const logFile = path.join(tmpDir, "dsh-purge-desktop.log");
  try {
    fs.mkdirSync(fakeApp, { recursive: true });
    fs.writeFileSync(fakeCmd, "@exit /b 0\r\n", "utf8");
    fs.writeFileSync(fakeAsar, "detached-asar-payload", "utf8");
    const desktopUrl = new URL("../lib/desktop.js", import.meta.url).href;
    fs.writeFileSync(
      parentScript,
      [
        `import { scheduleAsarSwapRestart } from ${JSON.stringify(desktopUrl)};`,
        "scheduleAsarSwapRestart({",
        `  exe: ${JSON.stringify(fakeCmd)},`,
        `  asar: ${JSON.stringify(fakeAsar)},`,
        "  waitPid: 0,",
        "  exit: false,",
        `  tmpDir: ${JSON.stringify(tmpDir)},`,
        "  env: process.env,",
        "});",
        "process.exit(0);",
        "",
      ].join("\n"),
      "utf8",
    );

    const parentRes = spawnSync(process.execPath, [parentScript], {
      env: { ...process.env, TEMP: tmpDir, TMP: tmpDir },
      stdio: "pipe",
    });
    assert.equal(parentRes.status, 0, String(parentRes.stderr || ""));

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (!fs.existsSync(fakeAsar) && fs.existsSync(fakeBak)) break;
      await new Promise((r) => setTimeout(r, 150));
    }

    assert.equal(fs.existsSync(fakeAsar), false, "detached swap should move app.asar after parent exited");
    assert.equal(fs.existsSync(fakeBak), true, "detached swap should produce app.asar.bak");
    assert.equal(fs.readFileSync(fakeBak, "utf8"), "detached-asar-payload");
    assert.equal(fs.existsSync(logFile), true);
    assert.match(fs.readFileSync(logFile, "utf8"), /moved asar -> bak \(verified\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("client.js apiJson -> isNetworkDisconnectError chain reaches doRestart disconnect recovery without misclassifying aborts", async () => {
  const clientSrc = fs.readFileSync(path.resolve("client.js"), "utf8");
  const start = clientSrc.indexOf("function apiUrl(p)");
  const end = clientSrc.indexOf("function promptBoxEmpty(");
  assert.ok(start > 0 && end > start);
  const helpersSrc = clientSrc.slice(start, end);

  let mode = "network";
  const ctx = {
    URL,
    AbortController,
    setTimeout,
    clearTimeout,
    window: { location: { origin: "http://127.0.0.1:43120" } },
    async fetch() {
      if (mode === "network") throw new TypeError("Failed to fetch");
      if (mode === "conn_aborted") throw new TypeError("net::ERR_CONNECTION_ABORTED");
      if (mode === "abort") {
        const err = new Error("The operation was aborted");
        err.name = "AbortError";
        throw err;
      }
      throw new Error("500 internal error");
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${helpersSrc}\nthis.apiJson = apiJson;\nthis.apiTimeoutMs = apiTimeoutMs;\nthis.isNetworkDisconnectError = isNetworkDisconnectError;\nthis.isAbortError = isAbortError;`, ctx);

  assert.equal(ctx.apiTimeoutMs("/dsh-purge/apply"), 360000);
  assert.equal(ctx.apiTimeoutMs("/dsh-purge/restart"), 500000);

  await assert.rejects(
    () => ctx.apiJson("/dsh-purge/restart", { method: "POST" }),
    (err) => {
      assert.equal(err.isNetworkError, true);
      assert.match(err.message, /Cannot reach the API/);
      assert.equal(ctx.isNetworkDisconnectError(err), true);
      return true;
    },
  );

  mode = "conn_aborted";
  await assert.rejects(
    () => ctx.apiJson("/dsh-purge/restart", { method: "POST" }),
    (err) => {
      assert.equal(ctx.isAbortError(err), false);
      assert.equal(err.isNetworkError, true);
      assert.equal(ctx.isNetworkDisconnectError(err), true);
      return true;
    },
  );

  mode = "abort";
  await assert.rejects(
    () => ctx.apiJson("/dsh-purge/restart", { method: "POST" }),
    (err) => {
      assert.equal(ctx.isAbortError(err), true);
      assert.equal(ctx.isNetworkDisconnectError(err), false);
      return true;
    },
  );

  const doRestartIdx = clientSrc.indexOf("const doRestart = useCallback");
  const doRestartSlice = clientSrc.slice(doRestartIdx, doRestartIdx + 1200);
  assert.match(doRestartSlice, /if \(isNetworkDisconnectError\(e\)\)/);
});

test("skipIdleSwap & dsh-purge-official-restarting prevent two-stage /dsh-purge/restart race", () => {
  const withSkip = buildElevatedCliScripts({
    nodeExe: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\repo\\bin\\dsh-purge.js",
    modeArg: "--apply",
    dshHome: "C:\\Users\\test\\.dsh",
    resultPath: "C:\\temp\\uac.json",
    innerPs1Path: "C:\\temp\\in.ps1",
    skipIdleSwap: true,
  });
  assert.match(withSkip.innerPs1, /\$env:DSH_PURGE_SKIP_IDLE_SWAP = '1'/);

  const withoutSkip = buildElevatedCliScripts({
    nodeExe: "C:\\Program Files\\nodejs\\node.exe",
    cliPath: "C:\\repo\\bin\\dsh-purge.js",
    modeArg: "--apply",
    dshHome: "C:\\Users\\test\\.dsh",
    resultPath: "C:\\temp\\uac.json",
    innerPs1Path: "C:\\temp\\in.ps1",
  });
  assert.equal(withoutSkip.innerPs1.includes("DSH_PURGE_SKIP_IDLE_SWAP"), false);

  const cliSrc = fs.readFileSync(path.resolve("bin/dsh-purge.js"), "utf8");
  assert.match(cliSrc, /DSH_PURGE_SKIP_IDLE_SWAP !== "1"/);
  assert.match(cliSrc, /asar_still_sealed: !moved/);
  assert.match(cliSrc, /asar_moved: moved/);
  assert.match(cliSrc, /relaunch_failed: moved/);

  const indexSrc = fs.readFileSync(path.resolve("lib/index.js"), "utf8");
  const restartIdx = indexSrc.indexOf('"/dsh-purge/restart"');
  const restartSlice = indexSrc.slice(restartIdx, restartIdx + 2500);
  assert.match(restartSlice, /skipIdleSwap:\s*true/);

  assert.match(ASAR_SWAP_PS1, /dsh-purge-official-restarting/);
  assert.match(ASAR_SWAP_PS1, /\.swap-active/);
  assert.match(ASAR_SWAP_PS1, /exit 3/);
  assert.match(ASAR_RENAME_WHEN_IDLE_PS1, /Test-RestartFlagActive/);
  assert.match(ASAR_RENAME_WHEN_IDLE_PS1, /Test-SwapLockBusy/);
});

test("Windows real ASAR_RENAME_WHEN_IDLE_PS1 normal unlocked path moves app.asar -> app.asar.bak and cleans locks", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only normal idle rename e2e test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-idle-ok-"));
  const fakeExe = path.join(tmpDir, "fake-dsh.cmd");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  const swapLock = `${fakeAsar}.swap-active`;
  const idleLock = `${fakeAsar}.rename-pending`;
  const fakeApp = path.join(tmpDir, "resources", "app");
  const idlePs1 = path.join(tmpDir, "idle.ps1");
  try {
    fs.mkdirSync(fakeApp, { recursive: true });
    fs.writeFileSync(fakeExe, "@exit /b 0\r\n", "utf8");
    fs.writeFileSync(fakeAsar, "idle-asar-payload", "utf8");
    fs.writeFileSync(idleLock, `${Date.now()}\n`, "utf8");
    fs.writeFileSync(idlePs1, ASAR_RENAME_WHEN_IDLE_PS1, "utf8");

    const idleRes = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", idlePs1, "-AsarPath", fakeAsar, "-ExePath", fakeExe, "-LockPath", idleLock],
      { env: { ...process.env, TEMP: tmpDir, TMP: tmpDir }, timeout: 15000, stdio: "pipe" },
    );
    assert.equal(idleRes.status, 0, String(idleRes.stderr || ""));
    assert.equal(fs.existsSync(fakeAsar), false, "unlocked idle script must move app.asar");
    assert.equal(fs.existsSync(fakeBak), true, "unlocked idle script must create app.asar.bak");
    assert.equal(fs.readFileSync(fakeBak, "utf8"), "idle-asar-payload");
    assert.equal(fs.existsSync(idleLock), false, ".rename-pending lock should be removed");
    assert.equal(fs.existsSync(swapLock), false, ".swap-active lock should be removed");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows real ASAR_RENAME_WHEN_IDLE_PS1 aborts cleanly when swap-active lock is held", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only exclusive lock race test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-swap-lock-"));
  const fakeExe = path.join(tmpDir, "fake-dsh.cmd");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  const swapLock = `${fakeAsar}.swap-active`;
  const idleLock = `${fakeAsar}.rename-pending`;
  const idlePs1 = path.join(tmpDir, "idle.ps1");
  const holderPs1 = path.join(tmpDir, "holder.ps1");
  fs.mkdirSync(path.dirname(fakeAsar), { recursive: true });
  fs.writeFileSync(fakeExe, "@exit /b 0\r\n", "utf8");
  fs.writeFileSync(fakeAsar, "lock-asar-payload", "utf8");
  fs.writeFileSync(idleLock, `${Date.now()}\n`, "utf8");
  fs.writeFileSync(idlePs1, ASAR_RENAME_WHEN_IDLE_PS1, "utf8");
  fs.writeFileSync(
    holderPs1,
    [
      `param([string]$LockFile)`,
      `$fs = [System.IO.File]::Open($LockFile, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)`,
      `[Console]::Out.WriteLine("LOCKED")`,
      `[Console]::Out.Flush()`,
      `$null = [Console]::In.ReadLine()`,
      `$fs.Dispose()`,
    ].join("\r\n"),
    "utf8",
  );

  let holder = null;
  try {
    holder = spawn("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", holderPs1, "-LockFile", swapLock], {
      windowsHide: true,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
    await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("holder timeout")), 10000);
      holder.stdout.on("data", (d) => {
        buf += String(d);
        if (buf.includes("LOCKED")) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });

    const idleRes = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", idlePs1, "-AsarPath", fakeAsar, "-ExePath", fakeExe, "-LockPath", idleLock],
      { env: { ...process.env, TEMP: tmpDir, TMP: tmpDir }, timeout: 10000, stdio: "pipe" },
    );
    assert.equal(idleRes.status, 0);
    assert.equal(fs.existsSync(fakeAsar), true, "idle script must not move app.asar while swap lock held");
    assert.equal(fs.existsSync(fakeBak), false, "idle script must not create .bak while swap lock held");
  } finally {
    if (holder) {
      try { holder.stdin.end("\n"); } catch {}
      await new Promise((resolve) => {
        const t2 = setTimeout(() => { try { holder.kill(); } catch {}; resolve(); }, 1500);
        holder.once("close", () => { clearTimeout(t2); resolve(); });
      });
    }
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Windows real runAsarSwapRestartSync fails when relaunch target exe is missing", async (t) => {
  if (process.platform !== "win32") {
    t.skip("Windows-only relaunch failure e2e test");
    return;
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-missing-exe-"));
  const missingExe = path.join(tmpDir, "missing-dsh.exe");
  const fakeAsar = path.join(tmpDir, "resources", "app.asar");
  const fakeBak = `${fakeAsar}.bak`;
  const fakeApp = path.join(tmpDir, "resources", "app");
  try {
    fs.mkdirSync(fakeApp, { recursive: true });
    fs.writeFileSync(fakeAsar, "asar-payload", "utf8");

    const res = await runAsarSwapRestartSync({
      exe: missingExe,
      asar: fakeAsar,
      waitPid: 0,
      initialDelayMs: 0,
      timeoutMs: 30000,
      tmpDir,
      env: { TEMP: tmpDir, TMP: tmpDir },
    });

    assert.equal(res.ok, false, "missing relaunch exe must return ok=false");
    assert.equal(res.moved, true, "asar -> bak still moved before relaunch check");
    assert.equal(res.code, 2);
    assert.match(res.error, /relaunch failed/i);
    assert.equal(fs.existsSync(fakeBak), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
