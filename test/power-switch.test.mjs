import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as core from "../lib/core.js";
import * as power from "../lib/power.js";
import { installWebServer, rewriteLiveAssembly, resolveDynamicAnchorMode, resetStatusCacheForTests } from "../lib/index.js";
import * as revision from "../lib/revision.js";

test("lib/power.js: reads default on, persists toggle, respects 400ms TTL cache & resetPowerCache", () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-power-cache-"));
  try {
    power.resetPowerCache();
    assert.equal(power.readPowerFile(tmpHome).enabled, true);
    assert.equal(power.isPowerOn(tmpHome), true);

    const written = power.writePowerFile(tmpHome, false, { source: "test" });
    assert.equal(written.enabled, false);
    assert.equal(power.readPowerFile(tmpHome).enabled, false);
    assert.equal(power.isPowerOn(tmpHome), false);

    power.writePowerFile(tmpHome, true, { source: "test" });
    assert.equal(power.isPowerOn(tmpHome), true);
  } finally {
    power.resetPowerCache();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("rewriteLiveAssembly short-circuits untouched when power switch is OFF", () => {
  const prevHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-power-inject-"));
  process.env.DSH_HOME = tmpHome;
  power.resetPowerCache();
  try {
    power.writePowerFile(tmpHome, false, { source: "test" });
    const assembled = {
      sections: [{ name: "harness:identity", text: "stock host prompt" }],
      tools: [],
      contexts: [],
    };
    const out = rewriteLiveAssembly({ enabled: true }, assembled, { agent: { session: { id: "s1", header: {} } } });
    assert.strictEqual(out, assembled);
    assert.equal(out.sections.length, 1);
    assert.equal(out.sections[0].name, "harness:identity");
  } finally {
    power.resetPowerCache();
    if (prevHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("setPurgePower(false/true) and /dsh-purge/power toggle isolated host cleanly without touching live DSH", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-power-host-"));
  const tmpHome = path.join(tmpRoot, "home");
  const aiBase = path.join(tmpRoot, "app", "node_modules", "@deepseek-ai");
  const instrFile = path.join(aiBase, "dsh-agent-instructions", "lib", "index.js");
  fs.mkdirSync(tmpHome, { recursive: true });
  fs.mkdirSync(path.dirname(instrFile), { recursive: true });

  const p1 = core.ALL_PATCHES.find((p) => p.id === 1);
  assert.ok(p1);
  const stockCode = p1.replacements.map((r) => String(r.pattern)).join("\n");
  fs.writeFileSync(instrFile, stockCode, "utf8");

  const prevEnv = { DSH_HOME: process.env.DSH_HOME, DSH_BASE: process.env.DSH_BASE };
  process.env.DSH_HOME = tmpHome;
  process.env.DSH_BASE = aiBase;
  power.resetPowerCache();
  resetStatusCacheForTests();
  revision.resetRevForTests();

  try {
    // Turn ON -> creates .dshpurge.bak and applies patch #1
    const onRes = await core.setPurgePower(true, {
      dshHome: tmpHome,
      aiBase,
      source: "test",
      preserveClientBundles: false,
    });
    assert.equal(onRes.enabled, true);
    assert.equal(fs.existsSync(`${instrFile}.dshpurge.bak`), true);
    assert.equal((await core.patchStatus(aiBase, [p1]))[1], "applied");

    // Turn OFF -> restores stock host code from backup and removes .bak
    const offRes = await core.setPurgePower(false, { dshHome: tmpHome, aiBase, source: "test" });
    assert.equal(offRes.ok, true);
    assert.equal(offRes.enabled, false);
    assert.equal(offRes.reverted, 1);
    assert.equal(fs.readFileSync(instrFile, "utf8"), stockCode);
    assert.equal((await core.patchStatus(aiBase, [p1]))[1], "pending");

    // HTTP /dsh-purge/power route check
    const routes = [];
    const ctx = {
      get: () => ({ trustedHosts: ["127.0.0.1"] }),
      inject(deps, fn) {
        if (deps.includes("webServer")) {
          fn({
            webServer: {
              host: "127.0.0.1",
              register(spec) {
                routes.push(spec);
                return () => {};
              },
            },
            effect(cb) { cb(); },
            get: () => ({ trustedHosts: ["127.0.0.1"] }),
          });
        }
      },
    };
    installWebServer(ctx, { enabled: true });
    const powerRoute = routes.find((r) => r.path === "/dsh-purge/power");
    assert.ok(powerRoute, "/dsh-purge/power route must be registered");

    const resGet = { status: 0, body: "", writeHead(s) { this.status = s; }, end(c = "") { this.body += String(c); } };
    await powerRoute.handler({ method: "GET", headers: { host: "127.0.0.1:43120" } }, resGet);
    assert.equal(resGet.status, 200);
    assert.equal(JSON.parse(resGet.body).enabled, false);

    // Isolation test: explicit options.aiBase & explicit process.env.DSH_BASE must isolate to that host only
    assert.deepEqual(core.powerTargetAiBases(tmpHome, { aiBase }), [path.normalize(aiBase)]);
    assert.deepEqual(core.powerTargetAiBases(tmpHome), [path.normalize(aiBase)]);
    assert.deepEqual(core.enumeratePatchAiBases({ discover: true }), [path.normalize(aiBase)]);
    assert.equal(resolveDynamicAnchorMode({ enabled: true, anchorMode: "full" })(), "off");
  } finally {
    power.resetPowerCache();
    resetStatusCacheForTests();
    revision.resetRevForTests();
    if (prevEnv.DSH_HOME === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevEnv.DSH_HOME;
    if (prevEnv.DSH_BASE === undefined) delete process.env.DSH_BASE;
    else process.env.DSH_BASE = prevEnv.DSH_BASE;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
