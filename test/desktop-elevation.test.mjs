import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { execFileSync } from "node:child_process";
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
  runElevatedDesktopCli,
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
    assert.match(launchPs1.outerPs1, /-Verb RunAs -PassThru/);
    assert.match(launchPs1.outerPs1, /'"C:\\temp\\swap-in\.ps1"'/);
    assert.equal(/\s-Wait\b/.test(launchPs1.outerPs1), false);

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
      tmpDir,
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
