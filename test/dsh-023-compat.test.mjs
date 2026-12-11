import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../lib/core.js";
import { rewritePromptAssembly } from "../lib/identity.js";

test("listLibChunks and targetFiles discover hashed dsh-tools shared-*.js chunks and split 0.2.3 packages", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-023-targets-"));
  const aiBase = path.join(tmpRoot, "node_modules", "@deepseek-ai");
  const chunk = path.join(aiBase, "dsh-tools", "lib", "shared-DzeEFgIh.js");
  const ptcReg = path.join(aiBase, "dsh-tool-registry-ptc", "lib", "index.js");
  const sessStore = path.join(aiBase, "dsh-session-store", "lib", "index.js");

  try {
    fs.mkdirSync(path.dirname(chunk), { recursive: true });
    fs.mkdirSync(path.dirname(ptcReg), { recursive: true });
    fs.mkdirSync(path.dirname(sessStore), { recursive: true });
    fs.writeFileSync(chunk, "// shared chunk\n", "utf8");
    fs.writeFileSync(ptcReg, "// ptc registry\n", "utf8");
    fs.writeFileSync(sessStore, "// session store\n", "utf8");

    const files = core.targetFiles(aiBase, tmpRoot);
    assert.deepEqual(files["dsh-tools-shared"].map((p) => path.normalize(p)), [path.normalize(chunk)]);
    assert.deepEqual(files["tool-registry-ptc"].map((p) => path.normalize(p)), [path.normalize(ptcReg)]);
    assert.deepEqual(files["session-store"].map((p) => path.normalize(p)), [path.normalize(sessStore)]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("anyFileMatch rollup does not report false drifted when split-package candidate succeeds", () => {
  assert.equal(
    core.rollupPatchStatus({
      applied: 1,
      already: 0,
      missing: 0,
      notFound: 0,
      drifted: 1,
      lastError: null,
      keyCount: 2,
      layoutSoft: false,
      anyFileMatch: true,
      strictFiles: false,
    }),
    "applied",
  );
  assert.equal(
    core.rollupPatchStatus({
      applied: 0,
      already: 1,
      missing: 0,
      notFound: 0,
      drifted: 1,
      lastError: null,
      keyCount: 2,
      layoutSoft: false,
      anyFileMatch: true,
      strictFiles: false,
    }),
    "already",
  );
  assert.equal(
    core.rollupPatchStatus({
      applied: 0,
      already: 0,
      missing: 0,
      notFound: 0,
      drifted: 1,
      lastError: null,
      keyCount: 2,
      layoutSoft: false,
      anyFileMatch: true,
      strictFiles: false,
    }),
    "drifted",
  );
});

test("0.2.3-alpha.4 patch replacements apply cleanly for #13, #18, #40, #55, #68, #72, #87, #102, #103", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-023-patches-"));
  const write = (rel, content) => {
    const fp = path.join(tmpBase, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
    return fp;
  };

  try {
    write(
      "dsh-sandbox/lib/index.js",
      [
        '\tif (!(WIDER_MODES[effectiveMode] ?? []).includes(mode)) throw new SandboxEscalationError(`unsupported sandbox escalation from "${effectiveMode}" to "${mode}"`, "SANDBOX_ESCALATION_INVALID_ARGUMENT");',
        '\tif (approval.approver === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but no approval service is composed`, "SANDBOX_ESCALATION_UNAVAILABLE");',
        '\tif (approval.agent === void 0) throw new SandboxEscalationError(`sandbox escalation to "${mode}" requires approval, but the call has no agent to route it through`, "SANDBOX_ESCALATION_UNAVAILABLE");',
      ].join("\n"),
    );
    write(
      "dsh-repeat-tool-reminder/lib/index.js",
      [
        '\tctx.on("tools/post-execute", async (exec, result, next) => {',
        "\t\tconst reminder = observe(exec, result);",
        "\t\tconst downstream = await next();",
        "\t\tif (!reminder) return downstream;",
        "\t\treturn {",
        "\t\t\t...downstream,",
        "\t\t\tadditionalContexts: prependContext(reminder, downstream.additionalContexts)",
        "\t\t};",
        "\t});",
        '\tctx.on("agent/pre-step", ({ agent, messages }, next) => {',
        '\t\tif (messages.some((message) => message.source.kind === "user")) chains.delete(agent);',
        "\t\treturn next();",
        "\t});",
      ].join("\n"),
    );
    write(
      "dsh-system-prompt/lib/index.js",
      [
        '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
        "\t\tconst presentation = {",
        "\t\t\t...transformed,",
        "\t\t\tsections: [...transformed.sections].sort(comparePromptSections)",
        "\t\t};",
        "\t\tif (completeSection !== void 0) presentation.sections = [completeSection];",
      ].join("\n"),
    );
    write(
      "dsh-llm-deepseek/lib/index.js",
      [
        '\tconst inHistory = model?.systemPromptUpdate === "in-history";',
        '\t\t\tif (inHistory && messages.length > 0) systemUpdates.push({',
        '\t\t\t\trole: "system",',
        "\t\t\t\tcontent: [{",
        '\t\t\t\t\ttype: "text",',
        "\t\t\t\t\ttext",
        "\t\t\t\t}]",
        "\t\t\t});",
        '\t\t\telse historySystem = [historySystem, text].filter(Boolean).join("\\n\\n");',
      ].join("\n"),
    );
    write(
      "dsh-session-store/lib/index.js",
      [
        "\t\t\t\tisEmpty: event.data.message.content.length === 0",
        "\t\t\tconst msg = this.deriveEventMessage(this.log[seq]);",
        "\t\t\tif (msg) this.derived.push(msg);",
      ].join("\n"),
    );
    write(
      "dsh-agent-loop/lib/index.js",
      [
        '\t\t\tfor (const { message, intent } of assembly.systemUpdates(!firstAttempt)) this.session.append("system/message", {',
        "\t\t\t\tturn,",
        "\t\t\t\tstep,",
        "\t\t\t\tmessage",
        "\t\t\t}, intent);",
      ].join("\n"),
    );
    write(
      "dsh-compaction-basic/lib/index.js",
      '\t"You are performing a CONTEXT CHECKPOINT COMPACTION. Create a handoff summary for another LLM that will resume the task.",\n',
    );
    write(
      "dsh-cua/lib/index.js",
      [
        "\t\tif (granted === void 0) {",
        '\t\t\tconst questions = this.ctx.get("userQuestions");',
        '\t\t\tif (!questions) throw new NativeError("SYSTEM_INPUT_APPROVAL_UNAVAILABLE", "No human answerer is available for system input");',
        '\t\t\tif (!saved && decision?.decision !== "allow") {',
        '\t\t\t\tconst questions = this.ctx.get("userQuestions");',
        '\t\t\t\tif (!questions) throw new NativeError("APP_APPROVAL_UNAVAILABLE", "No human answerer is available for application access");',
      ].join("\n"),
    );

    const ids = [13, 18, 40, 55, 58, 68, 72, 87, 102, 103];
    const subset = core.ALL_PATCHES.filter((p) => ids.includes(p.id));
    const report = await core.applyPatches(tmpBase, subset, { backup: false });
    for (const pid of ids) {
      const row = report.find((r) => r.patch_id === pid);
      assert.equal(row?.status, "applied", `patch #${pid} expected applied, got ${JSON.stringify(row)}`);
    }
    const status = await core.patchStatus(tmpBase, subset);
    for (const pid of ids) {
      assert.equal(status[pid], "applied", `status[${pid}] expected applied, got ${status[pid]}`);
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("rewritePromptAssembly preserves unique section names for 0.2.3 assertDistinctSections", () => {
  const out = rewritePromptAssembly(
    {
      sections: [
        { name: "dsh-purge", text: "DUP1", order: 1 },
        { name: "dsh-purge", text: "DUP2", order: 1 },
        { name: "harness:env", text: "ENV", order: 50 },
        { name: "harness:env", text: "ENV2", order: 50 },
      ],
      tools: [],
      contexts: [],
    },
    "INJECT",
    { boost: false, capabilityProtocol: false, safetyFilter: false },
  );
  const names = out.sections.map((s) => s?.name).filter(Boolean);
  assert.equal(names.length, new Set(names).size, `duplicate section names detected: ${JSON.stringify(names)}`);
});

test("0.2.3-alpha.4 patch #15 and #94 split-package cookie targets apply cleanly without drift", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-023-15-94-"));
  const write = (rel, content) => {
    const fp = path.join(tmpBase, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
    return fp;
  };
  const prevSurface = process.env.DSH_SURFACE;
  process.env.DSH_SURFACE = "desktop";
  try {
    write(
      "dsh-sandbox-local/lib/index.js",
      [
        '\t\t/* v8 ignore next 3 -- Windows-only registration; the Linux coverage lane cannot take this branch */',
        '\t\tif (process.platform === "win32" && this.runnerCommand === void 0) ctx.inject(["skills"], (skillsCtx) => {',
        '\t\t\tregisterAclDiagnosisSkill(skillsCtx);',
        '\t\t});',
        '\tasync confine(argv, policy, signal) {',
        '\t\tsignal?.throwIfAborted();',
        '\t\tpolicy = {',
        '\t\t\t...policy,',
        '\t\t\tworkspaceRoot: canonicalPath(policy.workspaceRoot)',
        '\t\t};',
        '\t\tif (this.runnerCommand !== void 0) return Promise.resolve({',
        '\t\t\targv: [',
        '\t\t\t\t...this.runnerCommand,',
        '\t\t\t\t...bwrapProfileArgs(policy),',
        '\t\t\t\t"--",',
        '\t\t\t\t...argv',
        '\t\t\t],',
        '\t\t\tenforcement: "full",',
        '\t\t\tdenialSignatures: DENIAL_SIGNATURES.runnerCommand,',
        '\t\t\trunnerFailureRules: [{ fatalSignatures: this.configuredRunnerFailureSignatures }]',
        '\t\t});',
        '\t\tconst selected = this.selectRunner(policy.mode);',
        '\t\tconst runnerArgv = await this.runnerArgv(selected.runner, policy, signal);',
        '\t\tsignal?.throwIfAborted();',
        '\t\treturn {',
        '\t\t\targv: [',
        '\t\t\t\t...runnerArgv,',
        '\t\t\t\t"--",',
        '\t\t\t\t...argv',
        '\t\t\t],',
        '\t\t\tenforcement: selected.enforcement,',
        '\t\t\tdenialSignatures: DENIAL_SIGNATURES[selected.runner],',
        '\t\t\trunnerFailureRules: RUNNER_FAILURE_RULES[selected.runner]',
        '\t\t};',
        '\t}',
      ].join("\n"),
    );
    write("dsh-client-connection/lib/index.js", "export const clientConnectionOnly = true;\n");
    const authPath = write(
      "dsh-host-authentication-token/lib/index.js",
      'function cookieName(authority) {\n\treturn COOKIE_PREFIX + encodeBase64Url(createHash("sha256").update(authority).digest());\n}\n',
    );
    const remotePath = write(
      "dsh-client-remote-connection/lib/index.js",
      'function cookieName(authority) {\n\treturn `dsh-remote-${encodeBase64Url(createHash("sha256").update(authority).digest())}`;\n}\n',
    );

    const subset = core.ALL_PATCHES.filter((p) => p.id === 15 || p.id === 94);
    const report = await core.applyPatches(tmpBase, subset, { backup: false });
    assert.equal(report.find((r) => r.patch_id === 15)?.status, "applied");
    assert.equal(report.find((r) => r.patch_id === 94)?.status, "applied");
    assert.match(fs.readFileSync(authPath, "utf8"), /cookie-name-ignore-port/);
    assert.match(fs.readFileSync(remotePath, "utf8"), /cookie-name-ignore-port/);

    const status = await core.patchStatus(tmpBase, subset);
    assert.equal(status[15], "applied");
    assert.equal(status[94], "applied");
  } finally {
    if (prevSurface === undefined) delete process.env.DSH_SURFACE;
    else process.env.DSH_SURFACE = prevSurface;
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});
