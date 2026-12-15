import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("lite purity: removed redteam/drill artifacts are absent from repository tree", () => {
  for (const forbiddenPath of [
    "lib/redteam",
    "presets",
    "skills",
    "lib/drill-grant.js",
    "lib/preset-compat.js",
    "lib/preset-default.js",
    "scripts/build-client.mjs",
  ]) {
    assert.equal(
      fs.existsSync(path.join(REPO_ROOT, forbiddenPath)),
      false,
      `${forbiddenPath} must not exist in dsh-purge-lite`,
    );
  }
});

test("lite purity: manifest, cordis.patch.yml, client.js, and runtime modules use dsh-purge-lite with power switch", () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
  assert.equal(pkg.name, "dsh-purge-lite");
  assert.deepEqual(pkg.dshTargets, ["0.3.0-rc.2"]);
  assert.equal(pkg.dsh?.client?.inject?.includes("@deepseek-ai/dsh-client-runtime"), false);
  assert.equal(pkg.exports["./redteam"], undefined);

  const cordis = fs.readFileSync(path.join(REPO_ROOT, "cordis.patch.yml"), "utf8");
  assert.match(cordis, /- id: dsh-purge-lite/);
  assert.equal(cordis.includes("redteam"), false);

  const client = fs.readFileSync(path.join(REPO_ROOT, "client.js"), "utf8");
  assert.match(client, /id: "dsh-purge-lite"/);
  assert.equal(client.includes('nav: "dsh-purge-lite"'), true);
  assert.equal(client.includes('"ver.host"'), true);
  assert.equal(client.includes('"ver.plugin"'), true);
  assert.equal(client.includes("s.host_version"), true);
  assert.equal(client.includes("s.plugin_version"), true);
  assert.equal(client.includes('"settings.section"'), true);
  assert.equal(client.includes('"settings.section.icon"'), true);
  assert.equal(client.includes('"need.restart"'), true);
  assert.equal(client.includes(".dshp-restart-hint"), true);
  assert.equal(client.includes('doAction("revert"'), false);
  assert.equal(client.includes("RestartAsk"), false);
  assert.equal(client.includes("dshp-restart-mask"), false);
  assert.equal(client.includes("HeroNewSessionMount"), false);
  assert.equal(client.includes("TabRowPurgeMount"), false);
  assert.equal(client.includes("PurgeLauncher"), false);
  assert.equal(client.includes("PurgeDock"), false);
  assert.equal(client.includes(".dshp-dock"), false);
  assert.equal(client.includes(".dshp-launch"), false);
  assert.equal(client.includes("/dsh-purge/power"), true);
  assert.equal(client.includes(".dshp-power{"), true);
  assert.equal(client.includes("AuthGate"), false);
  assert.equal(client.includes("EnvAdaptSendGate"), false);
  assert.equal(client.includes("__DSH_PURGE_DRILL_BEGIN__"), false);
});
