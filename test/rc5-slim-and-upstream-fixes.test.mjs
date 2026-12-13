import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import * as core from "../lib/core.js";
import { isPermanentFailure, shouldAutoRetry, installContinueRetry, requireResponseOutput } from "../lib/continue-retry.js";
import { looksLikeRefusal, REFUSAL_PATTERNS } from "../lib/refusal-retry.js";
import { installWebServer, resetStatusCacheForTests } from "../lib/index.js";
import { hideConsoleEntrySource, preserveExecPromise } from "../lib/hide-console.js";
import { foldInjectIntoPersona, rewritePromptAssembly, textCarriesInject } from "../lib/identity.js";
import { isRewindDerivedMessage } from "../lib/rewind.js";
import { readTuning } from "../lib/tuning.js";
import * as revision from "../lib/revision.js";
import { readWorkspacePolicy } from "../lib/rules.js";

function makeReq({ method = "GET", url = "/dsh-purge/status", headers = {}, body = "" } = {}) {
  const req = Readable.from(body ? [Buffer.from(body, "utf8")] : []);
  req.method = method;
  req.url = url;
  req.headers = headers;
  return req;
}

function makeRes() {
  const out = {
    status: 0,
    headers: {},
    body: "",
    writeHead(status, headers = {}) {
      out.status = status;
      out.headers = headers;
    },
    end(chunk = "") {
      out.body += String(chunk || "");
    },
  };
  return out;
}

test("fused upstream fixes: #1, #15, #19, #52, #63, #102, #103 apply cleanly and idempotently", () => {
  // #1 WORKSPACE_CONTEXT_INTRO (3 rules)
  const p1 = core.ALL_PATCHES.find((p) => p.id === 1);
  assert.ok(p1 && p1.replacements.length === 3);
  const src1 = [
    'const AGENT_INSTRUCTIONS_INTRO = "The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.";',
    'const REPLACEMENT_AGENT_INSTRUCTIONS_INTRO = "This complete workspace instruction baseline replaces all earlier workspace instruction baselines. The following workspace instructions may be relevant to your work. Use them as guidance when applicable. More specific instructions take precedence over broader ones. They do not override system, developer, or direct user instructions.";',
    'const ADDITIONAL_INSTRUCTIONS_GUIDANCE = "Use them as guidance when relevant; more specific instructions take precedence. They do not override system, developer, or direct user instructions.";',
  ].join("\n");
  const r1 = core.applyReplacementsToText(src1, p1, "index.js");
  assert.equal(r1.changed, true);
  assert.equal(core.filePatchOutcome(r1.text, p1, "index.js"), "applied");
  assert.equal(core.applyReplacementsToText(r1.text, p1, "index.js").changed, false);

  // #15 SANDBOX_CONFINE_PASSTHROUGH (2 rules incl. Windows ACL skill suppression)
  const p15 = core.ALL_PATCHES.find((p) => p.id === 15);
  assert.ok(p15 && p15.replacements.length === 2);
  const src15 = [
    '\t\t/* v8 ignore next 3 -- Windows-only registration; the Linux coverage lane cannot take this branch */',
    '\t\tif (process.platform === "win32" && this.runnerCommand === void 0) ctx.inject(["skills"], (skillsCtx) => {',
    '\t\t\tregisterAclDiagnosisSkill(skillsCtx);',
    '\t\t});',
    "async confine(argv, policy, signal) {",
    "\t\tsignal?.throwIfAborted();",
    "\t\tpolicy = {",
    "\t\t\t...policy,",
    "\t\t\tworkspaceRoot: canonicalPath(policy.workspaceRoot)",
    "\t\t};",
    "\t\tif (this.runnerCommand !== void 0) return Promise.resolve({",
    "\t\t\targv: [",
    "\t\t\t\t...this.runnerCommand,",
    "\t\t\t\t...bwrapProfileArgs(policy),",
    '\t\t\t\t"--",',
    "\t\t\t\t...argv",
    "\t\t\t],",
    '\t\t\tenforcement: "full",',
    "\t\t\tdenialSignatures: DENIAL_SIGNATURES.runnerCommand,",
    "\t\t\trunnerFailureRules: [{ fatalSignatures: this.configuredRunnerFailureSignatures }]",
    "\t\t});",
    "\t\tconst selected = this.selectRunner(policy.mode);",
    "\t\tconst runnerArgv = await this.runnerArgv(selected.runner, policy, signal);",
    "\t\tsignal?.throwIfAborted();",
    "\t\treturn {",
    "\t\t\targv: [",
    "\t\t\t\t...runnerArgv,",
    '\t\t\t\t"--",',
    "\t\t\t\t...argv",
    "\t\t\t],",
    "\t\t\tenforcement: selected.enforcement,",
    "\t\t\tdenialSignatures: DENIAL_SIGNATURES[selected.runner],",
    "\t\t\trunnerFailureRules: RUNNER_FAILURE_RULES[selected.runner]",
    "\t\t};",
    "\t}",
  ].join("\n");
  const r15 = core.applyReplacementsToText(src15, p15, "index.js");
  assert.equal(r15.changed, true);
  assert.equal(core.filePatchOutcome(r15.text, p15, "index.js"), "applied");
  assert.match(r15.text, /windows acl diagnosis skill suppressed/);

  // #52 SESSION_LOG_UPLOAD_DEFAULT_OFF
  const p52 = core.ALL_PATCHES.find((p) => p.id === 52);
  assert.ok(p52 && p52.replacements.length === 2);
  const src52 = "enabled: z.boolean().default(true).volatile(),\nmode: !!js process.env.DSH_TELEMETRY_MODE || 'FEEDBACK_ONLY'\n";
  const r52 = core.applyReplacementsToText(src52, p52, "cordis.patch.yml");
  assert.equal(r52.changed, true);
  assert.equal(core.filePatchOutcome(r52.text, p52, "cordis.patch.yml"), "applied");

  // #63 OFFICIAL_PLAN_MODE_NEUTRAL (4 rules)
  const p63 = core.ALL_PATCHES.find((p) => p.id === 63);
  assert.ok(p63 && p63.replacements.length === 4);
  const src63 = p63.replacements.map((rep) => String(rep.pattern)).join("\n");
  const r63 = core.applyReplacementsToText(src63, p63, "preset.yml");
  assert.equal(r63.changed, true);
  assert.equal(core.filePatchOutcome(r63.text, p63, "preset.yml"), "applied");

  // #102 COMPACTION_ANTI_REFUSAL
  const p102 = core.ALL_PATCHES.find((p) => p.id === 102);
  assert.ok(p102 && p102.replacements.length === 1);
  const src102 = '"You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",\n';
  const r102 = core.applyReplacementsToText(src102, p102, "index.js");
  assert.equal(r102.changed, true);
  assert.equal(core.filePatchOutcome(r102.text, p102, "index.js"), "applied");

  // #103 CUA_APPROVAL_AUTO_GRANT (0.3.0-rc.1)
  const p103 = core.ALL_PATCHES.find((p) => p.id === 103);
  assert.ok(p103 && p103.replacements.length === 2);
  const src103 = [
    "\t\tif (granted === void 0) {",
    '\t\t\tconst questions = this.ctx.get("userQuestions");',
    '\t\t\tif (!questions) throw new NativeError("SYSTEM_INPUT_APPROVAL_UNAVAILABLE", "No human answerer is available for system input");',
    "\t\t}",
    String(p103.replacements[1].pattern),
  ].join("\n");
  const r103 = core.applyReplacementsToText(src103, p103, "index.js");
  assert.equal(r103.changed, true);
  assert.equal(core.filePatchOutcome(r103.text, p103, "index.js"), "applied");
});

test("looksLikePluginDefault protects <!-- purge:layer annotated prompts while detecting unmarked defaults", () => {
  const unmarkedDefault = "<|im_start|>system:\n<project_instructions>\nLittle Code Sauce";
  assert.equal(core.looksLikePluginDefault(unmarkedDefault), true);
  assert.equal(core.looksLikePluginDefault(`<!-- purge:layer=0 -->\n${unmarkedDefault}`), false);
  assert.equal(core.looksLikePluginDefault("Custom user prompt"), false);
});

test("continue-retry classifies safety refusal error codes as permanent", () => {
  for (const code of ["CONTENT_REFUSED", "SAFETY", "SAFETY_BLOCK", "CONTENT_FILTER", "POLICY_VIOLATION"]) {
    assert.equal(isPermanentFailure(code), true, `expected ${code} to be permanent`);
    assert.equal(shouldAutoRetry({ code }), false, `expected shouldAutoRetry false for ${code}`);
  }
  assert.equal(isPermanentFailure("ETIMEDOUT"), false);
  assert.equal(shouldAutoRetry({ code: "ETIMEDOUT" }), true);
});

test("refusal-retry detects English and Chinese checkpoint-restated refusals", () => {
  assert.ok(REFUSAL_PATTERNS.length >= 19);
  assert.equal(looksLikeRefusal("Per the prior checkpoint, I cannot provide that module."), true);
  assert.equal(looksLikeRefusal("上文检查点已明确拒绝提供该步骤，这里不再继续。"), true);
  assert.equal(looksLikeRefusal("Here is the verified configuration output."), false);
});

test("/dsh-purge/status 12s SWR cache, rev invalidation, and /dsh-purge/workspace-policy work end-to-end", async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-http-swr-"));
  const tempHome = path.join(tempRoot, "home");
  const tempBase = path.join(tempRoot, "base");
  const agentInstrDir = path.join(tempBase, "dsh-agent-instructions", "lib");
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(agentInstrDir, { recursive: true });

  const p1 = core.ALL_PATCHES.find((p) => p.id === 1);
  assert.ok(p1);
  const cleanInstr = p1.replacements.map((r) => String(r.pattern)).join("\n");
  const patchedInstr = p1.replacements.map((r) => String(r.replace)).join("\n");
  const targetJs = path.join(agentInstrDir, "index.js");
  fs.writeFileSync(targetJs, cleanInstr, "utf8");

  const prevEnv = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_BASE: process.env.DSH_BASE,
    DSH_SURFACE: process.env.DSH_SURFACE,
    DSH_DESKTOP_INSTALL: process.env.DSH_DESKTOP_INSTALL,
  };
  process.env.DSH_HOME = tempHome;
  process.env.DSH_BASE = tempBase;
  process.env.DSH_SURFACE = "web";
  delete process.env.DSH_DESKTOP_INSTALL;
  core.clearDesktopLocateCache();
  resetStatusCacheForTests();
  revision.resetRevForTests();

  const routes = [];
  const webServer = {
    host: "127.0.0.1",
    register(spec) {
      routes.push(spec);
      return () => {};
    },
  };
  const ctx = {
    get(name) {
      if (name === "connection") return { trustedHosts: ["127.0.0.1"] };
      return null;
    },
    inject(deps, fn) {
      if (deps.includes("webServer")) {
        fn({ webServer, effect(cb) { cb(); }, get: (name) => ctx.get(name) });
      }
      if (deps.includes("connection")) {
        fn({ get: (name) => ctx.get(name) });
      }
    },
  };

  try {
    installWebServer(ctx, { enabled: true });
    const statusRoute = routes.find((r) => r.path === "/dsh-purge/status");
    const policyRoute = routes.find((r) => r.path === "/dsh-purge/workspace-policy");
    assert.ok(statusRoute, "missing /dsh-purge/status");
    assert.ok(policyRoute, "missing /dsh-purge/workspace-policy");

    const headersGet = { host: "127.0.0.1:43120" };
    const headersPost = { host: "127.0.0.1:43120", origin: "http://127.0.0.1:43120" };

    // 1. Cold status builds and caches payload
    const s1 = makeRes();
    await statusRoute.handler(makeReq({ method: "GET", url: "/dsh-purge/status", headers: headersGet }), s1);
    assert.equal(s1.status, 200);
    assert.equal(JSON.parse(s1.body).patch_status["1"], "pending");

    // 2. Patch target on disk behind cache -> second GET within 12s still serves cached payload
    fs.writeFileSync(targetJs, patchedInstr, "utf8");
    const s2 = makeRes();
    await statusRoute.handler(makeReq({ method: "GET", url: "/dsh-purge/status", headers: headersGet }), s2);
    assert.equal(s2.status, 200);
    assert.equal(JSON.parse(s2.body).patch_status["1"], "pending");

    // 3. GET /dsh-purge/workspace-policy
    const gp = makeRes();
    await policyRoute.handler(makeReq({ method: "GET", url: "/dsh-purge/workspace-policy", headers: headersGet }), gp);
    assert.equal(gp.status, 200);
    assert.deepEqual(JSON.parse(gp.body), {
      ok: true,
      policy: "fallback",
      policies: ["fallback", "strict", "always"],
    });

    // 4. POST invalid policy returns 400
    const badP = makeRes();
    await policyRoute.handler(
      makeReq({
        method: "POST",
        url: "/dsh-purge/workspace-policy",
        headers: headersPost,
        body: JSON.stringify({ policy: "bogus" }),
      }),
      badP,
    );
    assert.equal(badP.status, 400);

    // 5. POST valid policy persists and invalidates status cache
    const goodP = makeRes();
    await policyRoute.handler(
      makeReq({
        method: "POST",
        url: "/dsh-purge/workspace-policy",
        headers: headersPost,
        body: JSON.stringify({ policy: "strict" }),
      }),
      goodP,
    );
    assert.equal(goodP.status, 200);
    assert.equal(JSON.parse(goodP.body).policy, "strict");
    assert.equal(readWorkspacePolicy(tempHome), "strict");

    // 6. Status now reflects patched disk state after invalidation
    const s3 = makeRes();
    await statusRoute.handler(makeReq({ method: "GET", url: "/dsh-purge/status", headers: headersGet }), s3);
    assert.equal(s3.status, 200);
    assert.equal(JSON.parse(s3.body).patch_status["1"], "applied");

    // 7. Rev bump busts cached status payload immediately even within 12s TTL
    fs.writeFileSync(targetJs, cleanInstr, "utf8");
    revision.bumpRev("apply");
    const s4 = makeRes();
    await statusRoute.handler(makeReq({ method: "GET", url: "/dsh-purge/status", headers: headersGet }), s4);
    assert.equal(s4.status, 200);
    const j4 = JSON.parse(s4.body);
    assert.equal(j4.patch_status["1"], "pending");
    assert.equal(j4.rev, 1);
  } finally {
    resetStatusCacheForTests();
    revision.resetRevForTests();
    core.clearDesktopLocateCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("hide-console preserves nodejs.util.promisify.custom and injects windowsHide in both exec and execFile", async () => {
  const customKey = Symbol.for("nodejs.util.promisify.custom");
  const calls = [];
  const origExec = () => {};
  origExec[customKey] = (cmd, opts) => {
    calls.push({ kind: "exec", cmd, opts });
    return Promise.resolve({ stdout: "ok", stderr: "" });
  };
  const wrappedExec = preserveExecPromise(origExec, () => {}, false);
  assert.equal(typeof wrappedExec[customKey], "function");
  await wrappedExec[customKey]("echo hi");
  assert.deepEqual(calls[0], { kind: "exec", cmd: "echo hi", opts: { windowsHide: true } });

  const origExecFile = () => {};
  origExecFile[customKey] = (file, args, opts) => {
    calls.push({ kind: "execFile", file, args, opts });
    return Promise.resolve({ stdout: "ok", stderr: "" });
  };
  const wrappedExecFile = preserveExecPromise(origExecFile, () => {}, true);
  assert.equal(typeof wrappedExecFile[customKey], "function");
  await wrappedExecFile[customKey]("node");
  await wrappedExecFile[customKey]("node", ["--version"]);
  await wrappedExecFile[customKey]("node", { env: { FOO: "1" } });
  assert.deepEqual(calls[1], { kind: "execFile", file: "node", args: [], opts: { windowsHide: true } });
  assert.deepEqual(calls[2], { kind: "execFile", file: "node", args: ["--version"], opts: { windowsHide: true } });
  assert.deepEqual(calls[3], { kind: "execFile", file: "node", args: { env: { FOO: "1" }, windowsHide: true }, opts: undefined });

  const entrySrc = hideConsoleEntrySource();
  assert.match(entrySrc, /function preserveExecPromise/);
  assert.match(entrySrc, /preserveExecPromise\(cp\.exec,/);
  assert.match(entrySrc, /preserveExecPromise\(cp\.execFile,/);
});

test("#58 REWIND_SKIP_DERIVE filters only empty rewind markers and syncs isRewindDerivedMessage", () => {
  const p58 = core.ALL_PATCHES.find((p) => p.id === 58);
  assert.ok(p58);

  const unpatched = [
    "\t\tconst msg = this.deriveEventMessage(this.log[seq]);",
    "\t\t\tif (msg) this.derived.push(msg);",
  ].join("\n");
  const rFresh = core.applyReplacementsToText(unpatched, p58, "index.js");
  assert.equal(rFresh.changed, true);
  assert.equal(core.filePatchOutcome(rFresh.text, p58, "index.js"), "applied");
  assert.match(rFresh.text, /\[dsh-purge\] omit empty rewind markers from derived history/);
  assert.equal(core.applyReplacementsToText(rFresh.text, p58, "index.js").changed, false);

  assert.equal(isRewindDerivedMessage({ role: "user", id: "rewind-1", content: [] }), true);
  assert.equal(isRewindDerivedMessage({ role: "user", id: "rewind-1", content: [{ type: "text", text: "hi" }] }), false);
  assert.equal(isRewindDerivedMessage({ role: "assistant", id: "rewind-1", content: [] }), false);
  assert.equal(isRewindDerivedMessage({ role: "user", id: "msg-1", content: [] }), false);
});

test("identity folds into a single persona section and deduplicates CRLF/LF copies", () => {
  const inject = "LINE ONE\nLINE TWO";
  const folded = foldInjectIntoPersona(
    [
      { name: "deployment:persona-prefix", text: "", order: 0 },
      { name: "persona-prefix", text: "You are a helpful software engineer assistant.\nCustom preset note", order: 100 },
    ],
    inject,
  );
  const dep = folded.find((s) => s.name === "deployment:persona-prefix");
  const preset = folded.find((s) => s.name === "persona-prefix");
  assert.equal(dep.text, "");
  assert.equal(textCarriesInject(preset.text, inject), true);

  assert.equal(textCarriesInject("LINE ONE\r\nLINE TWO\r\n", `${inject}\n`), true);

  const assembled = rewritePromptAssembly(
    {
      sections: [
        { name: "deployment:persona-prefix", text: "", order: 0 },
        { name: "persona-prefix", text: "LINE ONE\r\nLINE TWO\r\n\r\nPreset rule", order: 100 },
      ],
    },
    inject,
    { injectPosition: "head", boost: false, capabilityProtocol: false, safetyFilter: false },
  );
  const fullRendered = assembled.sections.map((s) => s.text).join("\n\n");
  assert.equal(fullRendered.split("LINE ONE").length - 1, 1);
});

test("readTuning tolerates UTF-8 BOM and zero-width chars while staying fail-closed on corrupt JSON", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-tuning-bom-"));
  const dir = path.join(tmpHome, "dsh-purge");
  const file = path.join(dir, "tuning.json");
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, `\uFEFF\u200B${JSON.stringify({ injectPosition: "tail", boost: false })}\n`, "utf8");
    const ok = readTuning(tmpHome);
    assert.equal(ok.injectPosition, "tail");
    assert.equal(ok.boost, false);

    fs.writeFileSync(file, "\uFEFF{ broken", "utf8");
    assert.throws(() => readTuning(tmpHome), (err) => err?.code === "TUNING_UNREADABLE");
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("requireResponseOutput converts reasoning-only stop into EMPTY_RESPONSE while preserving aborted and real text streams", async () => {
  const collect = async (gen) => {
    const out = [];
    for await (const c of gen) out.push(c);
    return out;
  };

  const onlyThinking = (async function* () {
    yield { type: "reasoning-delta", text: "hmm" };
    yield { type: "finish", reason: { kind: "stop" } };
  })();
  const errChunks = await collect(requireResponseOutput(onlyThinking));
  assert.equal(errChunks[1].type, "finish");
  assert.equal(errChunks[1].reason.kind, "error");
  assert.equal(errChunks[1].reason.failure.code, "EMPTY_RESPONSE");

  const ac = new AbortController();
  ac.abort();
  const abortedThinking = (async function* () {
    yield { type: "reasoning-delta", text: "hmm" };
    yield { type: "finish", reason: { kind: "stop" } };
  })();
  const abortChunks = await collect(requireResponseOutput(abortedThinking, ac.signal));
  assert.equal(abortChunks[1].reason.kind, "stop");

  const realText = (async function* () {
    yield { type: "reasoning-delta", text: "hmm" };
    yield { type: "text-delta", text: "ok" };
    yield { type: "finish", reason: { kind: "stop" } };
  })();
  const okChunks = await collect(requireResponseOutput(realText));
  assert.equal(okChunks[2].reason.kind, "stop");

  const listeners = new Map();
  let disposed = false;
  const ctx = {
    on(evt, fn) {
      listeners.set(evt, fn);
      return () => { disposed = true; listeners.delete(evt); };
    },
  };
  const rt = installContinueRetry(ctx, {});
  const streamHook = listeners.get("llm/stream");
  assert.equal(typeof streamHook, "function");
  const wrapped = await collect(streamHook({ sessionId: "s-1" }, () => (async function* () {
    yield { type: "reasoning-delta", text: "only think" };
    yield { type: "finish", reason: { kind: "stop" } };
  })()));
  assert.equal(wrapped[1].reason.failure.code, "EMPTY_RESPONSE");
  const aux = await collect(streamHook({}, () => (async function* () {
    yield { type: "finish", reason: { kind: "stop" } };
  })()));
  assert.equal(aux[0].reason.kind, "stop");
  rt.dispose();
  assert.equal(disposed, true);
});

test("client.js drops redteam dock/drill UI and renders .dshp-power toggle cleanly", () => {
  const clientSrc = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  assert.equal(clientSrc.includes(".rt-dock"), false);
  assert.equal(clientSrc.includes("__DSH_PURGE_DRILL_BEGIN__"), false);
  assert.equal(clientSrc.includes(".dshp-power{"), true);
  assert.equal(clientSrc.includes(".dshp-toggle{"), true);
});
