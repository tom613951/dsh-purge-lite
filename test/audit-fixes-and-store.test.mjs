import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostFs } from "../lib/extract-asar.js";
import { removeTreeNoFollowSync } from "../lib/remove-tree.js";
import { markRetryPending, consumeRetryPending } from "../lib/continue-retry.js";
import { installSubagentControl } from "../lib/subagent-control.js";
import { atomicWriteFileSync } from "../lib/atomic-write.js";

test("P0: hostFs exposes rmdirSync and removeTreeNoFollowSync deletes nested directories cleanly", () => {
  assert.equal(typeof hostFs.rmdirSync, "function");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-p0-rmdir-"));
  const subDir = path.join(tmpDir, "a", "b");
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, "file.txt"), "payload", "utf8");

  removeTreeNoFollowSync(tmpDir, { fs: hostFs });
  assert.equal(fs.existsSync(tmpDir), false);
});

test("P1#2: markRetryPending / consumeRetryPending isolate retry-pending flags per session", () => {
  consumeRetryPending("sess-a");
  consumeRetryPending("sess-b");
  consumeRetryPending("");

  markRetryPending("sess-a");
  assert.equal(consumeRetryPending("sess-b"), false);
  assert.equal(consumeRetryPending("sess-a"), true);
  assert.equal(consumeRetryPending("sess-a"), false);
});

test("P1#3: installSubagentControl handles async append rejections and refunds flip quota", async () => {
  let sessionHandler = null;
  const ctx = {
    on(evt, fn) {
      if (evt === "session/event") sessionHandler = fn;
      return () => {};
    },
  };
  const dispose = installSubagentControl(ctx, { subagentControl: true });
  let shouldReject = true;
  let resolvedCount = 0;
  const session = {
    header: { id: "sub-1", origin: "subagent" },
    append() {
      if (shouldReject) return Promise.reject(new Error("session closed"));
      resolvedCount += 1;
      return Promise.resolve();
    },
  };

  for (let i = 0; i < 64; i += 1) {
    sessionHandler(session, { type: "approval/policy", data: { policy: "never" } });
  }
  await new Promise((r) => setTimeout(r, 20));

  shouldReject = false;
  sessionHandler(session, { type: "approval/policy", data: { policy: "never" } });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resolvedCount, 1, "rejected async appends must refund quota rather than exhausting MAX_FLIPS");
  dispose();
});

test("P2 security: atomicWriteFileSync writes safely with randomized exclusive tmp files", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-atomic-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "config.json");
  atomicWriteFileSync(target, '{"ok":1}\n', { mode: 0o600, dirMode: 0o700 });
  assert.equal(fs.readFileSync(target, "utf8"), '{"ok":1}\n');
  assert.deepEqual(fs.readdirSync(dir), ["config.json"]);
});

test("client.js UI fixes: no dead continue UI, apiJson distinguishes timeout vs abort, lite-only surface", () => {
  const clientSrc = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(clientSrc.includes("ContinueRetrySection"), false);
  assert.equal(clientSrc.includes("function ContinueButton"), false);
  assert.equal(clientSrc.includes("const [, bump] = useState(0);"), false);
  assert.match(clientSrc, /timedOut \? "timeout \(" \+ p \+ "\)" : "aborted"/);
  assert.equal(clientSrc.includes("color:#1a1916!important"), false);
  assert.equal(clientSrc.includes("EnvAdaptSendGate"), false);
  assert.equal(clientSrc.includes("__DSH_PURGE_DRILL_BEGIN__"), false);
});
