# dsh-purge-lite

DeepSeek Harness 精简专注版破甲插件：移除演练台与红队模块，只保留 **提示词注入 / 宿主补丁清洗 / 破甲总开关 / 拒答流式拦截与历史清洗 / 会话记忆 / 安全回退** 核心链路。

## 特性
- **纯净破甲聚焦**：剔除演练台 UI、红队预设/技能/工具集与额外授权弹窗，悬浮面板仅保留单视图「清洗与破甲控制台」。
- **破甲总开关（Power Switch）**：支持面板开关、CLI（`--on` / `--off` / `--toggle`）、工具 `purge_power` 及 HTTP `/dsh-purge/power`。关闭时即时停止提示词注入并从备份还原宿主补丁（桌面端自动从 `app.asar(.bak)` 补全缺失备份）；开启时恢复注入并重新应用补丁。
- **最新版本宿主适配**：专为 DeepSeek Harness `0.3.0-rc.2`（`DSH NEXT 2.0.28-next`）适配，动态扫描带哈希的 `dsh-tools/lib/shared-*.js` 与拆分包（`dsh-session-store`、`dsh-tool-registry-ptc`），并在 `dsh-system-prompt` 与运行时重写中保证节名去重与事务式桌面解包提交。
- **配置与备份兼容**：复用 `~/.dsh/dsh-purge/` 数据目录（`prompt-inject.md`、`tuning.json`、`power.json`、`applied.json`）及 `.dshpurge.bak` 备份约定。

## 常用命令
```bash
# 查看状态
dsh-purge-lite --status

# 应用全部清洗补丁与注入文件
dsh-purge-lite --apply

# 控制破甲总开关
dsh-purge-lite --on
dsh-purge-lite --off
dsh-purge-lite --toggle

# 回滚宿主补丁（保留 prompt-inject.md）
dsh-purge-lite --revert

# 校验语法、BOM、精简纯净度与全量单测
npm run ci
```
