import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { pathToFileURL, fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const JS_EXTS = new Set([".js", ".mjs", ".cjs"]);
const TEXT_EXTS = new Set([".js", ".mjs", ".cjs", ".json", ".yml", ".yaml", ".md", ".sh", ".html"]);
const SKIP_DIRS = new Set([".git", "node_modules"]);

function walkRepoFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRepoFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function hasUtf8Bom(buf) {
  return buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
}

const DSH_ALLOWED_SCHEMA_KEYWORDS = new Set([
  "type",
  "oneOf",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "enum",
  "const",
  "description",
  "title",
  "default",
  "examples",
]);

function validateSchemaObjects(node, toolName, nodePath, errors) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      validateSchemaObjects(node[i], toolName, `${nodePath}[${i}]`, errors);
    }
    return;
  }
  for (const key of Object.keys(node)) {
    if (!DSH_ALLOWED_SCHEMA_KEYWORDS.has(key)) {
      errors.push(`[schema] ${toolName}.${nodePath}: unsupported DSH JSON schema keyword ${JSON.stringify(key)}`);
    }
  }
  if (node.type === "object" && typeof node.additionalProperties !== "boolean") {
    errors.push(`[schema] ${toolName}.${nodePath}: type="object" missing boolean additionalProperties`);
  }
  if (node.properties && typeof node.properties === "object") {
    for (const [propKey, propVal] of Object.entries(node.properties)) {
      validateSchemaObjects(propVal, toolName, `${nodePath}.properties.${propKey}`, errors);
    }
  }
  if (node.items !== undefined) {
    validateSchemaObjects(node.items, toolName, `${nodePath}.items`, errors);
  }
  if (node.additionalProperties && typeof node.additionalProperties === "object") {
    validateSchemaObjects(node.additionalProperties, toolName, `${nodePath}.additionalProperties`, errors);
  }
  if (Array.isArray(node.oneOf)) {
    validateSchemaObjects(node.oneOf, toolName, `${nodePath}.oneOf`, errors);
  }
}

function checkToolSet(label, tools, { maxTotalTokens, maxSingleTokens }, errors) {
  const seen = new Set();
  let totalTokens = 0;
  let totalChars = 0;
  let maxTool = { name: "", tokens: 0 };

  for (const tool of tools) {
    const toolName = String(tool?.name || "");
    if (!toolName) {
      errors.push(`[tools:${label}] registered tool missing name`);
      continue;
    }
    if (seen.has(toolName)) {
      errors.push(`[tools:${label}] duplicate tool name: ${toolName}`);
    }
    seen.add(toolName);

    const schema = tool.parameters ?? tool.inputSchema ?? tool.schema ?? null;
    if (schema) {
      validateSchemaObjects(schema, `${label}:${toolName}`, "parameters", errors);
    }
    const payload = JSON.stringify({
      name: toolName,
      description: String(tool.description || ""),
      parameters: schema,
    });
    const chars = payload.length;
    const tokens = Math.ceil(chars / 4);
    totalChars += chars;
    totalTokens += tokens;
    if (tokens > maxTool.tokens) maxTool = { name: toolName, tokens };
    if (tokens > maxSingleTokens) {
      errors.push(`[tools:${label}] tool ${toolName} (${tokens} est. tokens) exceeds maxSingleTokens (${maxSingleTokens})`);
    }
  }

  if (totalTokens > maxTotalTokens) {
    errors.push(`[tools:${label}] total ${totalTokens} est. tokens exceeds maxTotalTokens (${maxTotalTokens})`);
  }
  console.log(
    `[ci-check] ${label} tools=${tools.length} chars=${totalChars} estTokens=${totalTokens}/${maxTotalTokens} maxSingle=${maxTool.name || "-"}:${maxTool.tokens}/${maxSingleTokens}`,
  );
}

async function main() {
  const errors = [];
  const files = walkRepoFiles(REPO_ROOT);

  let syntaxChecked = 0;
  let bomChecked = 0;
  for (const fp of files) {
    const ext = path.extname(fp).toLowerCase();
    const rel = path.relative(REPO_ROOT, fp);
    if (JS_EXTS.has(ext)) {
      syntaxChecked += 1;
      try {
        execFileSync(process.execPath, ["--check", fp], { stdio: "pipe" });
      } catch (err) {
        const stderr = err?.stderr ? String(err.stderr).trim() : String(err?.message || err);
        errors.push(`[syntax] ${rel}: ${stderr}`);
      }
    }
    if (TEXT_EXTS.has(ext)) {
      bomChecked += 1;
      const raw = fs.readFileSync(fp);
      if (raw.length >= 3 && hasUtf8Bom(raw)) {
        errors.push(`[bom] UTF-8 BOM detected in ${rel}`);
      }
      if (raw.toString("utf8").includes("\uFFFD")) {
        errors.push(`[utf8] U+FFFD replacement character detected in ${rel}`);
      }
    }
  }
  console.log(`[ci-check] syntax=${syntaxChecked} bomScan=${bomChecked}`);

  const pkgPath = path.join(REPO_ROOT, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  if (pkg?.name !== "dsh-purge-lite") {
    errors.push(`[manifest] name expected "dsh-purge-lite", got ${JSON.stringify(pkg?.name)}`);
  }
  if (pkg?.engines?.node !== ">=22.5.0") {
    errors.push(`[manifest] engines.node expected ">=22.5.0", got ${JSON.stringify(pkg?.engines?.node)}`);
  }
  if (pkg?.engines?.dsh !== undefined) {
    errors.push(`[manifest] engines.dsh should be omitted (no DSH version restriction), got ${JSON.stringify(pkg.engines.dsh)}`);
  }
  if (pkg?.peerDependencies?.["@deepseek-ai/dsh"] !== undefined) {
    errors.push(
      `[manifest] peerDependencies["@deepseek-ai/dsh"] should be omitted (no DSH version restriction), got ${JSON.stringify(pkg.peerDependencies["@deepseek-ai/dsh"])}`,
    );
  }
  if (pkg?.peerDependenciesMeta?.["@deepseek-ai/dsh"] !== undefined) {
    errors.push(`[manifest] peerDependenciesMeta["@deepseek-ai/dsh"] should be omitted`);
  }
  if (pkg?.dsh?.compatibility !== undefined) {
    errors.push(`[manifest] dsh.compatibility should be omitted`);
  }
  if (pkg?.scripts?.postinstall !== undefined) {
    errors.push(
      `[manifest] scripts.postinstall should be omitted (triggers pnpm 11 ERR_PNPM_IGNORED_BUILDS on GitHub installs), got ${JSON.stringify(pkg.scripts.postinstall)}`,
    );
  }
  if (pkg?.dshTarget !== pkg?.version) {
    errors.push(`[manifest] dshTarget (${pkg?.dshTarget}) must match version (${pkg?.version})`);
  }
  if (!Array.isArray(pkg?.dshTargets) || pkg.dshTargets.length !== 1 || pkg.dshTargets[0] !== pkg?.version) {
    errors.push(`[manifest] dshTargets expected [${JSON.stringify(pkg?.version)}], got ${JSON.stringify(pkg?.dshTargets)}`);
  }
  if ((pkg?.dsh?.client?.inject || []).includes("@deepseek-ai/dsh-client-runtime")) {
    errors.push("[manifest] dsh.client.inject must not reference removed @deepseek-ai/dsh-client-runtime");
  }
  const cordisRaw = fs.readFileSync(path.join(REPO_ROOT, "cordis.patch.yml"), "utf8");
  if (!cordisRaw.includes("id: dsh-purge-lite")) {
    errors.push("[manifest] cordis.patch.yml missing id: dsh-purge-lite");
  }

  // Verify lite purity across runtime files
  const purityNeedles = [
    "lib/redteam",
    "drill-grant",
    "preset-default",
    "EnvAdaptSendGate",
    "__DSH_PURGE_DRILL_BEGIN__",
    "redteam.enabled",
    "/dsh-purge/drill-grant",
    "/redteam/api",
  ];
  const runtimeFiles = files.filter((fp) => {
    const rel = path.relative(REPO_ROOT, fp).replace(/\\/g, "/");
    return (
      rel === "client.js" ||
      rel === "cordis.patch.yml" ||
      rel === "package.json" ||
      rel.startsWith("lib/") ||
      rel.startsWith("bin/")
    );
  });
  for (const fp of runtimeFiles) {
    const rel = path.relative(REPO_ROOT, fp).replace(/\\/g, "/");
    const raw = fs.readFileSync(fp, "utf8");
    for (const needle of purityNeedles) {
      if (raw.includes(needle)) {
        errors.push(`[lite-purity] ${rel} still references forbidden token ${JSON.stringify(needle)}`);
      }
    }
  }

  const prevDshHome = process.env.DSH_HOME;
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-purge-ci-"));
  const disposers = [];
  const coreTools = [];
  try {
    process.env.DSH_HOME = tmpHome;
    const indexUrl = pathToFileURL(path.join(REPO_ROOT, "lib", "index.js")).href;
    const indexMod = await import(indexUrl);
    const mockCtx = {
      tools: {
        register(spec) {
          coreTools.push(spec);
          return () => {};
        },
        guard() {
          return () => {};
        },
      },
      systemPrompt: {
        section() {
          return () => {};
        },
        add() {
          return () => {};
        },
        context() {
          return () => {};
        },
      },
      on() {
        return () => {};
      },
      inject() {},
      effect(fn) {
        const d = fn?.();
        if (typeof d === "function") disposers.push(d);
      },
      get() {
        return undefined;
      },
      scope: { active: true },
    };
    await indexMod.apply(mockCtx, {});
    const coreNames = new Set(coreTools.map((t) => t?.name));
    for (const required of ["purge_status", "purge_apply", "purge_revert", "purge_power", "purge_memory"]) {
      if (!coreNames.has(required)) {
        errors.push(`[tools:core] missing required core tool: ${required}`);
      }
    }
    checkToolSet("core", coreTools, { maxTotalTokens: 1500, maxSingleTokens: 650 }, errors);
  } finally {
    for (const d of disposers.splice(0).reverse()) {
      try {
        await d();
      } catch {
        /* ignore */
      }
    }
    if (prevDshHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prevDshHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }

  if (errors.length > 0) {
    for (const err of errors) console.error(`ERROR: ${err}`);
    process.exit(1);
  }
  console.log("[ci-check] ALL CHECKS PASSED");
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
