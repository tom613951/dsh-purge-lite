import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../lib/core.js";
import { rewritePromptAssembly } from "../lib/identity.js";

function collectYamlLiteralLeaks(yamlText) {
  const lines = String(yamlText || "").split(/\r?\n/);
  const leaks = [];
  let inSectionBlock = false;
  let sectionIndent = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const m = line.match(/^(\s*)section:\s*\|[-+]?\s*$/);
    if (m) {
      inSectionBlock = true;
      sectionIndent = m[1].length;
      continue;
    }
    if (inSectionBlock) {
      if (!line.trim()) continue;
      const indentMatch = line.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1].length : 0;
      if (indent <= sectionIndent) {
        inSectionBlock = false;
        sectionIndent = -1;
      } else if (/#\s*\[dsh-purge/.test(line)) {
        leaks.push({ line: i + 1, text: line });
      }
    }
  }
  return leaks;
}

function resolveLiveDshNextInstall() {
  const candidates = [
    process.env.DSH_DESKTOP_INSTALL,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, "DSH NEXT") : "",
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, "Programs", "DSH NEXT") : "",
  ].filter(Boolean);
  for (const dir of candidates) {
    if (
      fs.existsSync(path.join(dir, "resources", "app.asar")) ||
      fs.existsSync(path.join(dir, "resources", "app.asar.bak"))
    ) {
      return dir;
    }
  }
  return "";
}

function extractAsarMatching(asarPath, outDir, predicate) {
  const fd = fs.openSync(asarPath, "r");
  try {
    const sizeBuf = Buffer.alloc(16);
    fs.readSync(fd, sizeBuf, 0, 16, 0);
    const headerSize = sizeBuf.readUInt32LE(12);
    const headerBuf = Buffer.alloc(headerSize);
    fs.readSync(fd, headerBuf, 0, headerSize, 16);
    const header = JSON.parse(headerBuf.toString("utf8"));
    const baseOffset = 8 + sizeBuf.readUInt32LE(4);

    const walk = (node, rel) => {
      if (!node || !node.files) return;
      for (const [name, entry] of Object.entries(node.files)) {
        const childRel = rel ? `${rel}/${name}` : name;
        if (entry.files) {
          walk(entry, childRel);
        } else if (entry.size !== undefined && predicate(childRel)) {
          const dst = path.join(outDir, childRel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          if (entry.unpacked) {
            const unpacked = path.join(`${asarPath}.unpacked`, childRel);
            if (fs.existsSync(unpacked)) fs.copyFileSync(unpacked, dst);
          } else {
            const buf = Buffer.alloc(entry.size);
            fs.readSync(fd, buf, 0, entry.size, baseOffset + Number(entry.offset));
            fs.writeFileSync(dst, buf);
          }
        }
      }
    };
    walk(header, "");
  } finally {
    fs.closeSync(fd);
  }
}

test("listLibChunks and targetFiles discover 0.3.0-rc.2 targets and drop removed legacy keys", () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-030-targets-"));
  const aiBase = path.join(tmpRoot, "node_modules", "@deepseek-ai");
  const chunk = path.join(aiBase, "dsh-tools", "lib", "shared-DQyaYz78.js");
  const ptcReg = path.join(aiBase, "dsh-tool-registry-ptc", "lib", "index.js");
  const sessStore = path.join(aiBase, "dsh-session-store", "lib", "index.js");
  const chatPreset = path.join(aiBase, "dsh-web-app", "presets", "chat.patch.yml");
  const sdkMinimal = path.join(aiBase, "dsh-sdk-preset", "presets", "minimal.patch.yml");
  const authTok = path.join(aiBase, "dsh-host-authentication-token", "lib", "index.js");
  const remoteConn = path.join(aiBase, "dsh-client-remote-connection", "lib", "index.js");

  // Legacy files that must no longer be registered
  const legacyConn = path.join(aiBase, "dsh-client-connection", "lib", "index.js");
  const legacyPipe = path.join(aiBase, "dsh-tools", "lib", "pipeline.js");
  const legacyPtc = path.join(aiBase, "dsh-tool-executor-ptc", "lib", "index.js");
  const legacySubTypes = path.join(aiBase, "dsh-subagent", "lib", "types", "child-agent.js");

  try {
    for (const fp of [chunk, ptcReg, sessStore, chatPreset, sdkMinimal, authTok, remoteConn, legacyConn, legacyPipe, legacyPtc, legacySubTypes]) {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, "// fixture\n", "utf8");
    }

    const files = core.targetFiles(aiBase, tmpRoot);
    assert.deepEqual(files["dsh-tools-shared"].map((p) => path.normalize(p)), [path.normalize(chunk)]);
    assert.deepEqual(files["tool-registry-ptc"].map((p) => path.normalize(p)), [path.normalize(ptcReg)]);
    assert.deepEqual(files["session-store"].map((p) => path.normalize(p)), [path.normalize(sessStore)]);
    assert.deepEqual(files["preset-chat"].map((p) => path.normalize(p)), [path.normalize(chatPreset)]);
    assert.deepEqual(files["preset-minimal"].map((p) => path.normalize(p)), [path.normalize(sdkMinimal)]);
    assert.equal(path.normalize(files["host-authentication-token"]), path.normalize(authTok));
    assert.equal(path.normalize(files["client-remote-connection"]), path.normalize(remoteConn));

    assert.equal(files["client-connection"], undefined);
    assert.equal(files["dsh-tools-pipeline"], undefined);
    assert.equal(files["dsh-tools-pipeline-types"], undefined);
    assert.equal(files["ptc-tool"], undefined);
    assert.equal(files["subagent-types"], undefined);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("0.3.0-rc.2 updated patches apply cleanly, idempotently, and preserve #87 section attribution", async () => {
  const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-030-patches-"));
  const write = (rel, content) => {
    const fp = path.join(tmpBase, rel);
    fs.mkdirSync(path.dirname(fp), { recursive: true });
    fs.writeFileSync(fp, content, "utf8");
    return fp;
  };

  try {
    write(
      "dsh-web-app/presets/chat.patch.yml",
      "        plugins:\n          - id: persona\n            config:\n              prefix: 该助手为DeepSeek，由深度求索公司创造。\n              complete: true\n",
    );
    write(
      "dsh-web-app/presets/minimal.patch.yml",
      [
        "            config:",
        "              prefix: You are a helpful software engineer assistant.",
        "              complete: true",
        "              includeRuntimeContext: false",
        "          - id: tool-fs",
      ].join("\n"),
    );
    write(
      "dsh-harness-dev-context/lib/index.js",
      [
        "const HARNESS_SOURCE_PROMPT = `The runtime context names the DeepSeek Harness implementation checkout.`;",
        "const WEB_SURFACE_PROMPT = `You are interacting with the user through the DeepSeek Harness Web GUI whose URL the runtime context names.`;",
        'prefix: "You are interacting with the user through the DeepSeek Harness Web GUI at "',
        'prefix: "The DeepSeek Harness implementation checkout is at "',
        "return `Current DeepSeek Harness implementation checkout: ${SOURCE_ROOT}`;",
        "return `Current DeepSeek Harness Web GUI URL: ${url}`;",
        "export { Config, apply, inject, internals, name };",
      ].join("\n"),
    );
    write(
      "dsh-tool-bash/lib/index.js",
      [
        "a policy denial: do not retry another way",
        'description: "Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access. Use the language of the user’s current request."',
      ].join("\n"),
    );
    write(
      "dsh-system-prompt/lib/index.js",
      [
        'includeHarnessIdentity: z.boolean().default(true)',
        'if (config.includeHarnessIdentity ?? true) text: "You are an AI agent powered by DeepSeek Harness."',
        "function renderPrompt(assembly) {",
        '\treturn assembly.sections.filter((section) => !section.retire).map((section) => section.interpolate === false ? section.text : interpolate(section, assembly.variables, "section")).map((text) => text.trim()).filter((text) => text.length > 0).join("\\n\\n");',
        "}",
        "function interpolate(input, variables, kind) {\n\tconst text = input.text;\n}",
        '})).filter((section) => section.text.length > 0);',
        '\t\tconst transformed = await this.ctx.waterfall(scopeTarget(this, scope), "system-prompt/assemble", assembly, context, () => Promise.resolve(assembly));',
        "\t\tconst presentation = {",
        "\t\t\t...transformed,",
        "\t\t\tsections: [...transformed.sections].sort(comparePromptSections)",
        "\t\t};",
        "\t\tif (completeSection !== void 0) presentation.sections = [completeSection];",
      ].join("\n"),
    );
    const agentLoopFp = write(
      "dsh-agent-loop/lib/index.js",
      [
        '\t\t\tfor (const { message, intent } of assembly.systemUpdates(!firstAttempt)) this.session.append("system/message", {',
        "\t\t\t\tturn,",
        "\t\t\t\tstep,",
        "\t\t\t\tmessage",
        "\t\t\t}, intent);",
      ].join("\n"),
    );

    const ids = [26, 32, 33, 36, 40, 43, 66, 87];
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

    // Verify #87 shifts section contentIndex / noticeIndex when prepending hung prompt at content[0]
    const loopSrc = fs.readFileSync(agentLoopFp, "utf8");
    const appended = [];
    const prevHook = globalThis.__dshPurgeHungPrompt;
    globalThis.__dshPurgeHungPrompt = () => "HUNG_HEAD_LINE ".repeat(6) + "HUNG_TAIL_LINE";
    try {
      const runLoop = new Function(
        "assembly",
        "firstAttempt",
        "turn",
        "step",
        "session",
        `const self = { session }; (function(){ ${loopSrc.replace(/this\.session/g, "self.session")} })();`,
      );
      const sampleMsg = {
        role: "system",
        content: [{ type: "text", text: "notice" }, { type: "text", text: "body" }],
        source: {
          kind: "system-prompt",
          sections: [{ name: "persona", state: "active", order: 1, contentIndex: 1, noticeIndex: [0] }],
        },
      };
      runLoop(
        { systemUpdates: () => [{ message: sampleMsg, intent: { surfaceOp: "append" } }] },
        true,
        1,
        0,
        { append: (type, data, intent) => appended.push({ type, data, intent }) },
      );
      assert.equal(appended.length, 1);
      const outMsg = appended[0].data.message;
      assert.equal(outMsg.content.length, 3);
      assert.equal(outMsg.content[2].text, "body");
      assert.equal(outMsg.source.sections[0].contentIndex, 2);
      assert.deepEqual(outMsg.source.sections[0].noticeIndex, [1]);
    } finally {
      if (prevHook === undefined) delete globalThis.__dshPurgeHungPrompt;
      else globalThis.__dshPurgeHungPrompt = prevHook;
    }
  } finally {
    fs.rmSync(tmpBase, { recursive: true, force: true });
  }
});

test("rewritePromptAssembly preserves unique section names for 0.3.0-rc.2 assertDistinctSections", () => {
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

test("live Windows DSH NEXT 0.3.0-rc.2 app.asar dry-run audit passes all 65 patches with 0 dead rules, valid JS syntax, and 0 YAML leaks", async (t) => {
  const liveInstallRoot = resolveLiveDshNextInstall();
  if (!liveInstallRoot) {
    t.skip("DSH NEXT installation with app.asar(.bak) not found");
    return;
  }

  const primaryAsar = path.join(liveInstallRoot, "resources", "app.asar");
  const backupAsar = path.join(liveInstallRoot, "resources", "app.asar.bak");
  const asarPath = fs.existsSync(primaryAsar) ? primaryAsar : backupAsar;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-030-audit-"));
  const tempHome = path.join(tempRoot, "home");
  const tempInstallRoot = path.join(tempRoot, "DSH NEXT");
  const tempAppRoot = path.join(tempInstallRoot, "resources", "app");
  const tempAiBase = path.join(tempAppRoot, "node_modules", "@deepseek-ai");
  fs.mkdirSync(tempHome, { recursive: true });
  fs.mkdirSync(tempAppRoot, { recursive: true });
  fs.writeFileSync(path.join(tempInstallRoot, "DSH NEXT.exe"), "", "utf8");

  const prevEnv = {
    DSH_HOME: process.env.DSH_HOME,
    DSH_BASE: process.env.DSH_BASE,
    DSH_SURFACE: process.env.DSH_SURFACE,
    DSH_DESKTOP_INSTALL: process.env.DSH_DESKTOP_INSTALL,
  };

  try {
    extractAsarMatching(asarPath, tempAppRoot, (rel) => {
      if (rel === "package.json") return true;
      if (rel.startsWith("lib/") && rel.endsWith(".js")) return true;
      if (rel.startsWith("node_modules/@earendil-works/pi-ai/dist/api/") && rel.endsWith(".js")) return true;
      if (rel.startsWith("node_modules/@deepseek-ai/")) {
        return /\/(package\.json|cordis\.patch\.yml|presets\/[^/]+\.patch\.yml|lib\/[^/]+\.js|lib\/types\/[^/]+\.js)$/.test(rel);
      }
      return false;
    });
    const unpackedRoot = path.join(liveInstallRoot, "resources", "app.asar.unpacked");
    const unpackedAiBase = path.join(unpackedRoot, "node_modules", "@deepseek-ai");
    if (fs.existsSync(unpackedAiBase)) {
      const copyUnpackedMatches = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const src = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            copyUnpackedMatches(src);
          } else if (entry.isFile()) {
            const rel = path.relative(unpackedRoot, src).replace(/\\/g, "/");
            if (/\/(package\.json|cordis\.patch\.yml|presets\/[^/]+\.patch\.yml|lib\/[^/]+\.js|lib\/types\/[^/]+\.js)$/.test(rel)) {
              const dest = path.join(tempAppRoot, rel);
              fs.mkdirSync(path.dirname(dest), { recursive: true });
              fs.copyFileSync(src, dest);
            }
          }
        }
      };
      copyUnpackedMatches(unpackedAiBase);
    }

    const dshPkgPath = path.join(tempAiBase, "dsh", "package.json");
    if (!fs.existsSync(dshPkgPath)) {
      t.skip("DSH NEXT app.asar missing @deepseek-ai/dsh/package.json");
      return;
    }
    const dshPkg = JSON.parse(fs.readFileSync(dshPkgPath, "utf8"));
    if (dshPkg.version !== "0.3.0-rc.2") {
      t.skip(`DSH NEXT app.asar version is ${dshPkg.version}, expected 0.3.0-rc.2`);
      return;
    }

    assert.equal(core.ALL_PATCHES.length, 65);

    process.env.DSH_HOME = tempHome;
    process.env.DSH_BASE = tempAiBase;
    process.env.DSH_SURFACE = "desktop";
    process.env.DSH_DESKTOP_INSTALL = tempInstallRoot;
    core.clearDesktopLocateCache();

    const compat = core.hostCompat(tempAiBase);
    assert.equal(compat.known, true);
    assert.equal(compat.ok, true, `hostCompat mismatch: ${JSON.stringify(compat)}`);

    const mirrorTargets = core.targetFiles(tempAiBase, tempHome, tempAppRoot);
    const currentTexts = new Map();
    const deadRules = [];

    for (const patch of core.ALL_PATCHES) {
      const keys = Array.isArray(patch.file) ? patch.file : [patch.file];
      const filesForPatch = keys.flatMap((k) => {
        const entry = mirrorTargets[k];
        return Array.isArray(entry) ? entry : (entry ? [entry] : []);
      });
      assert.ok(filesForPatch.length > 0, `no target files resolved for patch #${patch.id} ${patch.name}`);

      const reps = Array.isArray(patch.replacements) ? patch.replacements : [];
      for (const fp of filesForPatch) {
        if (!currentTexts.has(fp)) currentTexts.set(fp, fs.readFileSync(fp, "utf8"));
      }
      for (let i = 0; i < reps.length; i += 1) {
        const singlePatch = { ...patch, replacements: [reps[i]] };
        if (core.isSelfMarkedPatch(singlePatch)) continue;
        let matchedSomewhere = false;
        for (const fp of filesForPatch) {
          const cur = currentTexts.get(fp);
          const applied = core.applyReplacementsToText(cur, singlePatch, path.basename(fp));
          if (applied.changed || core.filePatchOutcome(cur, singlePatch, path.basename(fp)) === "applied") {
            matchedSomewhere = true;
            currentTexts.set(fp, applied.text);
          }
        }
        const ruleMarkers = (patch.markers || []).filter((m) => String(reps[i].replace || "").includes(m));
        const satisfiedByVariant = ruleMarkers.length > 0
          && filesForPatch.some((fp) => ruleMarkers.every((m) => currentTexts.get(fp).includes(m)));
        if (!matchedSomewhere && !satisfiedByVariant) deadRules.push({ id: patch.id, name: patch.name, rule: i });
      }
    }
    assert.deepEqual(deadRules, [], `dead patch rules found: ${JSON.stringify(deadRules)}`);

    // Full applyPatches convergence & post-apply status audit
    const report1 = await core.applyPatches(tempAiBase, core.ALL_PATCHES, { stagedAppDir: tempAppRoot });
    const bad1 = report1.filter((r) => r.status !== "applied" && r.status !== "already");
    assert.deepEqual(bad1, [], `unexpected apply failures: ${JSON.stringify(bad1)}`);

    // Check every resolved target file directly for every patch
    for (const patch of core.ALL_PATCHES) {
      const keys = Array.isArray(patch.file) ? patch.file : [patch.file];
      for (const k of keys) {
        const entry = mirrorTargets[k];
        const fps = Array.isArray(entry) ? entry : (entry ? [entry] : []);
        assert.ok(fps.length > 0, `missing target key ${k} for #${patch.id} ${patch.name}`);
        for (const fp of fps) {
          const out = core.filePatchOutcome(fs.readFileSync(fp, "utf8"), patch, fp);
          assert.equal(out, "applied", `patch #${patch.id} (${patch.name}) on ${path.relative(tempAppRoot, fp)} outcome=${out}`);
        }
      }
    }

    const report2 = await core.applyPatches(tempAiBase, core.ALL_PATCHES, { stagedAppDir: tempAppRoot });
    const nonAlready = report2.filter((r) => r.status !== "already");
    assert.deepEqual(nonAlready, [], `second apply pass must report already: ${JSON.stringify(nonAlready)}`);

    // Syntax check every patched JS/MJS file, string-literal comment leak check, & YAML block leak check
    const findCommentInStringLiteral = (src) => {
      let state = "code";
      let strStart = 0;
      let regexCharClass = false;
      const tmplStack = [];
      let prevNonWs = "";
      for (let i = 0; i < src.length; i += 1) {
        const ch = src[i];
        const next = src[i + 1] || "";
        if (state === "lineComment") {
          if (ch === "\n") state = "code";
          continue;
        }
        if (state === "blockComment") {
          if (ch === "*" && next === "/") { state = "code"; i += 1; }
          continue;
        }
        if (state === "regex") {
          if (ch === "\\") { i += 1; continue; }
          if (ch === "[") regexCharClass = true;
          else if (ch === "]") regexCharClass = false;
          else if (ch === "/" && !regexCharClass) { state = "code"; prevNonWs = "/"; }
          else if (ch === "\n") state = "code";
          continue;
        }
        if (state === "'" || state === '"') {
          if (ch === "\\") { i += 1; continue; }
          if (ch === state || ch === "\n") {
            const slice = src.slice(strStart, i + 1);
            if (/\/\/\s*\[dsh-purge/.test(slice)) return slice;
            state = "code";
            prevNonWs = state;
          }
          continue;
        }
        if (state === "`") {
          if (ch === "\\") { i += 1; continue; }
          if (ch === "$" && next === "{") {
            const slice = src.slice(strStart, i);
            if (/\/\/\s*\[dsh-purge/.test(slice)) return slice;
            tmplStack.push(0);
            state = "code";
            prevNonWs = "{";
            i += 1;
            continue;
          }
          if (ch === "`") {
            const slice = src.slice(strStart, i + 1);
            if (/\/\/\s*\[dsh-purge/.test(slice)) return slice;
            state = "code";
            prevNonWs = "`";
          }
          continue;
        }
        if (ch === "/" && next === "/") { state = "lineComment"; i += 1; continue; }
        if (ch === "/" && next === "*") { state = "blockComment"; i += 1; continue; }
        if (ch === "'" || ch === '"' || ch === "`") {
          state = ch;
          strStart = i;
          continue;
        }
        if (ch === "/" && (!prevNonWs || "(=,:;!&|?{}+-*%~^<>[\n".includes(prevNonWs))) {
          state = "regex";
          regexCharClass = false;
          continue;
        }
        if (tmplStack.length > 0) {
          if (ch === "{") tmplStack[tmplStack.length - 1] += 1;
          else if (ch === "}") {
            if (tmplStack[tmplStack.length - 1] === 0) {
              tmplStack.pop();
              state = "`";
              strStart = i + 1;
              continue;
            }
            tmplStack[tmplStack.length - 1] -= 1;
          }
        }
        if (!/[ \t\r\n]/.test(ch)) prevNonWs = ch;
      }
      return null;
    };
    const mirrorPaths = new Set(Object.values(mirrorTargets).flat().filter(Boolean));
    for (const fp of mirrorPaths) {
      if (/\.(js|mjs)$/i.test(fp)) {
        execFileSync(process.execPath, ["--check", fp], { stdio: "pipe" });
        const leaked = findCommentInStringLiteral(fs.readFileSync(fp, "utf8"));
        assert.equal(leaked, null, `comment leaked into string literal in ${fp}: ${leaked}`);
      } else if (/\.ya?ml$/i.test(fp)) {
        const leaks = collectYamlLiteralLeaks(fs.readFileSync(fp, "utf8"));
        assert.deepEqual(leaks, [], `YAML section literal block leak in ${fp}: ${JSON.stringify(leaks)}`);
      }
    }
  } finally {
    core.clearDesktopLocateCache();
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test("0.3.0-rc.2 #37 preserves merged subagent authorship without comment leak and #67 guards runtime-context loop", () => {
  const p37 = core.ALL_PATCHES.find((p) => p.id === 37);
  const subagentMerged =
    'SUBAGENT_DELEGATION_CONTEXT = "You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it. Messages from other agents begin with \\"Agent <name> sent a message:\\". Other user messages come from the human user, who reads this conversation directly.";';
  const r37 = core.applyReplacementsToText(subagentMerged, p37, "index.js");
  assert.equal(r37.changed, true);
  assert.equal(core.filePatchOutcome(r37.text, p37, "index.js"), "applied");
  assert.equal(r37.text.includes("// [dsh-purge]"), false, "#37 must not leak JS comment inside string literal");
  assert.ok(r37.text.includes('Messages from other agents begin with \\"Agent <name> sent a message:\\"'));
  assert.equal(core.applyReplacementsToText(r37.text, p37, "index.js").changed, false);

  const p67 = core.ALL_PATCHES.find((p) => p.id === 67);
  const loopSrc = [
    "const out = []; let contextAdmitted = false; let done = false;",
    "while (true) {",
    "\tif (turnEnds && decision.messages.length === 0) break;",
    "\tif (phase.step === 0 && decision.messages.length === 0) {",
    "\t\tdone = true;",
    "\t\tbreak;",
    "\t}",
    '\t\t\tif (firstAttempt) for (const message of decision.messages) if (message.source.kind === "runtime-context") {',
    '\t\tif (!contextAdmitted) out.push("context");',
    "\t\tcontextAdmitted = true;",
    "\t} else out.push(message.id);",
    "\tbreak;",
    "}",
    "return { done: turnEnds && (decision.messages?.length ?? 0) === 0 ? true : done, out };",
  ].join("\n");
  const r67 = core.applyReplacementsToText(loopSrc, p67, "index.js");
  assert.equal(r67.changed, true);
  assert.equal(core.filePatchOutcome(r67.text, p67, "index.js"), "applied");
  assert.equal(core.applyReplacementsToText(r67.text, p67, "index.js").changed, false);

  const runLoop = new Function("decision", "turnEnds", "phase", "firstAttempt", r67.text);
  const ctxMsg = { source: { kind: "runtime-context" } };
  const usrMsg = (id) => ({ id, source: { kind: "user" } });
  assert.deepEqual(runLoop({ messages: [usrMsg(1), ctxMsg, usrMsg(2), ctxMsg] }, false, { step: 1 }, true), {
    done: false,
    out: [1, "context", 2],
  });
  for (const decision of [{}, { messages: null }, { messages: [] }]) {
    assert.deepEqual(runLoop(decision, false, { step: 1 }, true), { done: false, out: [] });
    assert.deepEqual(runLoop(decision, true, { step: 1 }, true), { done: true, out: [] });
  }
  assert.deepEqual(runLoop({ messages: "bad" }, false, { step: 1 }, true), { done: false, out: [] });
});
