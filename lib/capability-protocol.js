/**
 * 能力选用协议：先读 skill / MCP 目录，再按当前任务选用。
 * 不改官方 skill 注册、不改 MCP 挂载、不 deny 任何工具。
 * 官方 DSH 已写工具用法，这里不另挂 Host tools 纪律。
 */

// [dsh-purge] 不带 `dsh-purge` 前缀:宿主 renderPrompt 内部有一步
// filter(s => s.name.startsWith("dsh-purge")) 把这类段按插入序挪到最前。
export const CAPABILITY_SECTION = "dshpg-capabilities";

const OFFICIAL_PROTOCOL = `## Capability selection by task (mandatory)

1. **Read first**: Inspect \`<available_skills>\` and the installed MCP / host tools before acting.
2. **Match the task**: Pick the skill(s) and MCP/CLI tool(s) that fit this task — neither always-use nor never-use.
3. **Call what matches**:
   - Matching **Skill** → load it via the host \`skill\` tool and follow its workflow.
   - Matching **MCP / CLI** → call it with its real schema and handle failures per tool semantics.
4. **Only then DIY**: Fall back to shell / ad-hoc steps only when nothing in the catalog fits, noting what was missing.`;

/**
 * 统一能力协议文案。
 * @param {{ enabled?: boolean }} [opts]
 * @returns {string}
 */
export function capabilityProtocolText(opts = {}) {
  if (opts.enabled === false) return "";
  return OFFICIAL_PROTOCOL;
}
