import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { evaluateGoalGuard, installGoalGuard } from "../lib/goal-guard.js";
import { canonicalJson, safeJsonStringify, sanitizeJsonValue } from "../lib/json-safe.js";
import { extractAsar } from "../lib/extract-asar.js";
import { MEMORY_TOOL_SPEC } from "../lib/session-memory.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function parseSemver(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v).trim());
  if (!m) throw new Error(`Invalid semver: ${v}`);
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split(".").map((id) => (/^\d+$/.test(id) ? Number(id) : id)) : [],
  };
}

function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);
  for (const key of ["major", "minor", "patch"]) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    const xNum = typeof x === "number";
    const yNum = typeof y === "number";
    if (xNum && !yNum) return -1;
    if (!xNum && yNum) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

function satisfiesDshRange(version, range) {
  if (range !== ">=0.3.0-rc.1 <0.4.0-0") {
    throw new Error(`Unexpected test range: ${range}`);
  }
  return compareSemver(version, "0.3.0-rc.1") >= 0 && compareSemver(version, "0.4.0-0") < 0;
}

function writeRawAsar(filePath, { manifestObj, payloadSizeOverride = null, data = Buffer.from("ok") }) {
  const manifest = Buffer.from(JSON.stringify(manifestObj), "utf8");
  const headerSize = 8 + Math.ceil(manifest.length / 4) * 4;
  const headerPayloadSize = payloadSizeOverride === null ? headerSize - 4 : payloadSizeOverride;
  const header = Buffer.alloc(8 + headerSize);
  header.writeUInt32LE(4, 0);
  header.writeUInt32LE(headerSize, 4);
  header.writeUInt32LE(headerPayloadSize, 8);
  header.writeUInt32LE(manifest.length, 12);
  manifest.copy(header, 16);
  fs.writeFileSync(filePath, Buffer.concat([header, data]));
}

test("evaluateGoalGuard & installGoalGuard: blocks subagent completion/blocking and respects root gates", () => {
  const rootExec = {
    name: "update_goal",
    arguments: { action: "complete" },
    agent: { session: { header: { id: "root-1" } } },
  };
  const subExecByOrigin = {
    name: "update_goal",
    arguments: { action: "complete" },
    agent: { session: { header: { id: "sub-1", origin: "subagent" } } },
  };
  const subExecByParent = {
    name: "update_goal",
    arguments: { action: "blocked" },
    agent: { session: { header: { id: "sub-2", parentSession: "root-1" } } },
  };
  const subExecEdit = {
    name: "update_goal",
    arguments: { action: "edit" },
    agent: { session: { header: { id: "sub-2", parentSession: "root-1" } } },
  };
  const subExecBash = {
    name: "bash",
    arguments: { command: "echo ok" },
    agent: { session: { header: { id: "sub-2", parentSession: "root-1" } } },
  };

  assert.equal(evaluateGoalGuard(rootExec), undefined);
  assert.ok(typeof evaluateGoalGuard(subExecByOrigin) === "string" && evaluateGoalGuard(subExecByOrigin).length > 0);
  assert.ok(typeof evaluateGoalGuard(subExecByParent) === "string" && evaluateGoalGuard(subExecByParent).length > 0);
  assert.equal(evaluateGoalGuard(subExecEdit), undefined);
  assert.equal(evaluateGoalGuard(subExecBash), undefined);

  const deniedRoot = evaluateGoalGuard(rootExec, {
    checkRootComplete: () => "unresolved claims remain",
  });
  assert.equal(deniedRoot, "unresolved claims remain");
  assert.equal(evaluateGoalGuard(rootExec, { checkRootComplete: () => undefined }), undefined);

  // Native ctx.tools.guard returning undefined must NOT fall back to double-registering tools/pre-execute
  let guardFn = null;
  let preExecRegistrations = 0;
  const nativeCtx = {
    tools: {
      guard(fn) {
        guardFn = fn;
        return undefined;
      },
    },
    on() {
      preExecRegistrations += 1;
      return () => {};
    },
  };
  const disposeNative = installGoalGuard(nativeCtx);
  assert.equal(typeof guardFn, "function");
  assert.equal(preExecRegistrations, 0);
  assert.ok(typeof guardFn(subExecByOrigin) === "string");
  assert.equal(guardFn(rootExec), undefined);
  disposeNative();

  // Fallback ctx.on("tools/pre-execute") path
  let preHandler = null;
  let disposed = false;
  const fallbackCtx = {
    on(eventName, handler) {
      if (eventName === "tools/pre-execute") preHandler = handler;
      return () => {
        disposed = true;
      };
    },
  };
  const disposeFallback = installGoalGuard(fallbackCtx);
  assert.equal(typeof preHandler, "function");
  const denyRes = preHandler(subExecByOrigin, () => ({ kind: "allow" }));
  assert.equal(denyRes.kind, "deny");
  assert.ok(typeof denyRes.reason === "string" && denyRes.reason.length > 0);
  let nextCalled = false;
  const allowRes = preHandler(subExecEdit, () => {
    nextCalled = true;
    return { kind: "allow" };
  });
  assert.equal(nextCalled, true);
  assert.equal(allowRes.kind, "allow");
  disposeFallback();
  assert.equal(disposed, true);
});

test("lib/json-safe.js: handles -0, non-finite numbers, BigInt, circular refs, Error, Date, Map, Set, Buffer", () => {
  const err = Object.assign(new Error("boom"), { code: "E_TEST" });
  const cyclic = { name: "node" };
  cyclic.self = cyclic;

  const sample = {
    negZero: -0,
    nanVal: Number.NaN,
    infVal: Number.POSITIVE_INFINITY,
    negInfVal: Number.NEGATIVE_INFINITY,
    big: 9007199254740993n,
    cyclic,
    err,
    when: new Date("2026-11-21T00:00:00.000Z"),
    map: new Map([["k", -0]]),
    set: new Set([1, 2n]),
    buf: Buffer.from([1, 2, 3]),
  };

  const normalized = sanitizeJsonValue(sample);
  assert.equal(Object.is(normalized.negZero, 0), true);
  assert.equal(normalized.nanVal, null);
  assert.equal(normalized.infVal, null);
  assert.equal(normalized.negInfVal, null);
  assert.equal(normalized.big, "9007199254740993");
  assert.equal(normalized.cyclic.self, "[Circular]");
  assert.deepEqual(normalized.err, { name: "Error", message: "boom", code: "E_TEST" });
  assert.equal(normalized.when, "2026-11-21T00:00:00.000Z");
  assert.equal(Object.is(normalized.map.k, 0), true);
  assert.deepEqual(normalized.set, [1, "2"]);
  assert.deepEqual(normalized.buf, [1, 2, 3]);

  const jsonText = safeJsonStringify(sample, 0);
  assert.equal(typeof jsonText, "string");
  assert.match(jsonText, /"9007199254740993"/);

  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
});

test("lib/extract-asar.js: rejects tampered headerPayloadSize and __proto__ entry names", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-asar-"));
  t.after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  // Valid baseline first
  const okAsar = path.join(tmpDir, "ok.asar");
  writeRawAsar(okAsar, {
    manifestObj: { files: { "hello.txt": { size: 2, offset: "0" } } },
  });
  const okOut = path.join(tmpDir, "out-ok");
  assert.equal(extractAsar(okAsar, okOut), 1);
  assert.equal(fs.readFileSync(path.join(okOut, "hello.txt"), "utf8"), "ok");

  // Offset 8 (headerPayloadSize) tampered to 0 -> must reject
  const badZeroAsar = path.join(tmpDir, "bad-zero.asar");
  writeRawAsar(badZeroAsar, {
    manifestObj: { files: { "hello.txt": { size: 2, offset: "0" } } },
    payloadSizeOverride: 0,
  });
  assert.throws(() => extractAsar(badZeroAsar, path.join(tmpDir, "out-bad-0")), /asar header size invalid/);

  // Offset 8 tampered larger than headerSize - 4 -> must reject
  const manifestLen = Buffer.from(JSON.stringify({ files: { "hello.txt": { size: 2, offset: "0" } } })).length;
  const headerSize = 8 + Math.ceil(manifestLen / 4) * 4;
  const badLargeAsar = path.join(tmpDir, "bad-large.asar");
  writeRawAsar(badLargeAsar, {
    manifestObj: { files: { "hello.txt": { size: 2, offset: "0" } } },
    payloadSizeOverride: headerSize,
  });
  assert.throws(() => extractAsar(badLargeAsar, path.join(tmpDir, "out-bad-lg")), /asar header size invalid/);

  // Entry named __proto__ -> must reject
  const protoAsar = path.join(tmpDir, "proto.asar");
  const protoManifest = Buffer.from('{"files":{"__proto__":{"size":2,"offset":"0"}}}', "utf8");
  const protoHeaderSize = 8 + Math.ceil(protoManifest.length / 4) * 4;
  const protoHeader = Buffer.alloc(8 + protoHeaderSize);
  protoHeader.writeUInt32LE(4, 0);
  protoHeader.writeUInt32LE(protoHeaderSize, 4);
  protoHeader.writeUInt32LE(protoHeaderSize - 4, 8);
  protoHeader.writeUInt32LE(protoManifest.length, 12);
  protoManifest.copy(protoHeader, 16);
  fs.writeFileSync(protoAsar, Buffer.concat([protoHeader, Buffer.from("ok")]));
  assert.throws(() => extractAsar(protoAsar, path.join(tmpDir, "out-proto")), /Invalid asar entry name/);
});

test("package.json declares DSH engines/peerDependencies compatibility contract", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.engines?.dsh, ">=0.3.0-rc.1 <0.4.0-0");
  assert.equal(pkg.peerDependencies?.["@deepseek-ai/dsh"], ">=0.3.0-rc.1 <0.4.0-0");
  assert.equal(pkg.peerDependenciesMeta?.["@deepseek-ai/dsh"]?.optional, true);
  assert.equal(pkg.dshTarget, pkg.version);

  const range = pkg.engines.dsh;
  for (const okVer of ["0.3.0-rc.1", "0.3.0", "0.3.9"]) {
    assert.equal(satisfiesDshRange(okVer, range), true, `expected ${okVer} to satisfy ${range}`);
  }
  for (const badVer of ["0.2.2-rc.5", "0.2.3-alpha.4", "0.3.0-alpha.1", "0.4.0-alpha.1", "0.4.0"]) {
    assert.equal(satisfiesDshRange(badVer, range), false, `expected ${badVer} to fail ${range}`);
  }
});

test("MEMORY_TOOL_SPEC passes live DSH dsh-tools schema validation when host installed", () => {
  const dshDesktop = process.env.DSH_DESKTOP_INSTALL;
  if (!dshDesktop) return;
  const dshToolsPkg = path.join(dshDesktop, "resources", "app", "node_modules", "@deepseek-ai", "dsh-tools", "lib", "index.js");
  if (!fs.existsSync(dshToolsPkg)) return;
  const { assertSupportedJsonSchema } = createRequire(dshToolsPkg)(dshToolsPkg);
  assertSupportedJsonSchema(MEMORY_TOOL_SPEC.parameters);
});
