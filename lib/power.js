/**
 * 破甲总开关 / master power switch.
 *
 * 布尔值落盘于 `<DSH_HOME>/dsh-purge/power.json`，缺文件视为「开」。
 * - 运行期（即时）：控制提示词注入、system-prompt/assemble 改写、hung 兜底；
 * - 宿主补丁层（重启完全生效）：关 = 补齐 .dshpurge.bak 后回滚还原；开 = 重新打补丁。
 */
import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "./atomic-write.js";

const FILE_NAME = "power.json";
const TTL_MS = 400;

let cache = { home: "", mtimeMs: -2, at: 0, enabled: true };

export function powerFile(dshHome) {
  if (!dshHome) return "";
  return path.join(String(dshHome), "dsh-purge", FILE_NAME);
}

export function readPowerFile(dshHome) {
  const fp = powerFile(dshHome);
  if (!fp) return { enabled: true, at: "", source: "default" };
  try {
    const doc = JSON.parse(fs.readFileSync(fp, "utf8"));
    return {
      enabled: doc?.enabled !== false,
      at: typeof doc?.at === "string" ? doc.at : "",
      source: "file",
    };
  } catch {
    return { enabled: true, at: "", source: "default" };
  }
}

export function writePowerFile(dshHome, enabled) {
  const fp = powerFile(dshHome);
  const doc = { enabled: Boolean(enabled), at: new Date().toISOString(), version: 1 };
  if (!fp) return doc;
  atomicWriteFileSync(fp, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
  let mtimeMs = -1;
  try {
    mtimeMs = fs.statSync(fp).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  cache = { home: String(dshHome), mtimeMs, at: Date.now(), enabled: Boolean(enabled) };
  return doc;
}

export function isPowerOn(dshHome) {
  if (!dshHome) return true;
  const home = String(dshHome);
  const now = Date.now();
  let mtimeMs = -2;
  try {
    mtimeMs = fs.statSync(powerFile(home)).mtimeMs;
  } catch {
    mtimeMs = -1;
  }
  if (cache.home === home && cache.mtimeMs === mtimeMs && now - cache.at < TTL_MS) return cache.enabled;
  const enabled = readPowerFile(home).enabled;
  cache = { home, mtimeMs, at: now, enabled };
  return enabled;
}

export function resetPowerCache() {
  cache = { home: "", mtimeMs: -2, at: 0, enabled: true };
}
