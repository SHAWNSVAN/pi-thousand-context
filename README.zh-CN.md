# pi-thousand-context

[English](README.md)

面向 Pi 长会话上下文压缩的个人扩展。本 fork 针对 `256K`、`512K` 和 `1M` token
窗口重新调整精简 ACP 压缩栈，同时保持模型侧常驻接口很小。

## 功能

- 固定窗口档位（`256k`、`512k`、`1m`），默认按模型的有效上下文窗口自动选择，
  也支持显式覆盖。
- 精简的模型侧工具面：`compress` 保持为直接工具；低频的 `decompress`、
  `search_context`、`acp_status` 和 `acp_cache` 操作共用 `acp_context` 工具，
  并配一段简短常驻提示。
- 主模型写摘要：由当前活跃模型生成摘要，不配置独立摘要模型。
- 可配置的软 nudge usage 地板、可选的空闲压缩检查，以及渲染时的折叠后重锚。
- 仅使用用户级配置（`~/.pi/acp.json`）和用户 prompt pack
  （`~/.pi/acp/packs`）。
- 明确标记的资料历史预算（实验）：纯文本真人消息可用独占行
  `[tc-reference]` / `[/tc-reference]` 包裹资料。最近 5 条真人消息中，只有能
  容纳在 20,000 token 预算内的完整连续后缀（从新到旧）继续保留近期用户保护；
  当前输入和独立受保护段始终完整保留。未闭合、嵌套、引用、代码示例或非文本
  内容保持保守处理。超出预算的资料正文通过既有 `compress` 入口折叠，段前后
  指令片段保持逐字可见。

## 安装

```bash
pi install npm:@shawn-svan/pi-thousand-context
pi install git:github.com/SHAWNSVAN/pi-thousand-context

# 或在本地 checkout 中安装
pi install .
```

不要与其他 ACP 压缩扩展同时启用本包，否则工具和钩子会重复注册。安装后请开始新的
Pi 会话。

## 环境要求

- Node.js 20 或更新版本。
- Pi 宿主机需提供用于命名系统提示区段的 `systemPromptOptions`。旧版宿主机不会收到
  常驻 ACP 提示。

## 用法

安装后开始新的 Pi 会话。随着上下文增长，扩展会注入压缩提醒，并向模型提供
`compress` 和 `acp_context` 工具。折叠后，block 摘要会继续显示在对话中；只有当摘要
缺少所需细节时，模型才应搜索或解压。

面向用户的命令：

- `/acp` 或 `/acp-status` 显示上下文用量、block 层级、token 明细和压缩状态。
- `/acp-config` 打开 `~/.pi/acp.json` 的 TUI 设置面板；非 TUI 模式下直接编辑该文件。
- `/acp-cache` 显示 prompt cache 对账；加上 `full` 可查看逐行明细。
- `/acp-search <query>` 搜索折叠 block 的摘要；`/acp-decompress <blockId>` 预览
  某个 block，但不会将其展开。
- `/acp-prune compress` 手动开启一轮，要求模型把当前 kernel 推荐的全部区间逐段
  写摘要并经一次 `compress` 提交（不需要范围或摘要参数）；按实际工具结果报告
  成功、漏段或拒绝，不自动重试。

## 配置

配置和 prompt pack 仅支持用户级：

- `~/.pi/acp.json`：ACP 设置。
- `~/.pi/acp/packs`：用户 prompt pack，与内置 pack 一起使用。

项目级 `.pi/acp.json` 和 `.pi/acp/packs` 会被忽略。

扩展会按有效上下文窗口，从 `256k`、`512k`、`1m` 中选择最近的一档；等距时选择较低
档位。可在 `~/.pi/acp.json` 顶层设置 `windowPreset` 为 `auto`（默认）、`256k`、
`512k` 或 `1m` 来覆盖自动选择。

| 档位 | 软 nudge 地板 | 压力阈值 | 紧急 / 截断 | 增长步长 | 最小压力收益 | 近期区 | 保护近期 `read` | 最小压缩范围 | 摘要上限 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| `256k` | `0`（关闭） | 75% | 95% | 50K | 5K（kernel 默认） | 5 条 / 5K | 否 | 5K | 20K 字符 |
| `512k` | 20% | 70% | 90% | 100K | 10K | 12 条 / 25K | 是 | 10K | 30K 字符 |
| `1m` | 40% | 65% | 85% | 150K | 20K | 20 条 / 50K | 是 | 20K | 60K 字符 |

`acp.json` 中的显式值优先于档位默认值。`compress` 下的设置按字段解析，优先级为
模型 > provider > 全局。

Pi 内置自动压缩启用时，压力、紧急和截断阈值还会额外限制在 Pi 的触发阈值
（`contextWindow - reserveTokens`，读取 `compaction.reserveTokens` /
`compaction.modelOverrides["provider/model"]`，缺省为 Pi 默认 16384）以下并留安全边距，
避免 Pi 先触发可被取消的自动压缩。实际只压低 `256k` 档位的紧急/截断阈值；`512k` 和
`1m` 保持上表值，`compaction.enabled=false` 时不施加该限制。

其他设置：

- `compress.minNudgeUsagePct` 设置软增长 nudge 的地板（支持比例或百分比字符串）。
  `0` 表示关闭；压力层和紧急层 nudge 不受影响。面板中此项名为 “Nudge floor”。
- `compress.reanchor` 控制折叠后渲染到最新活跃 block 摘要末尾的提示。不设置时使用
  默认的“重读文件并检查 `git status`”提示，`""` 关闭，非空字符串设为自定义文本。
  存量摘要不会被修改，因此再次折叠不会叠加；该行不占常驻 token。
- `idleCompact` 默认关闭。设为 `true` 或
  `{ "enabled": true, "idleMinutes": 29 }`，会在前缀空闲后显示一次压缩 nudge；
  `idleMinutes` 默认为 29。
- `costPrune` 默认开启。旧工具输出的累计缓存重读费达到后缀重写费的 2/3，或距最后一条
  完成的 assistant 消息超过 1 小时（缓存已过期）时，在 outbound 视图里替换为
  `[Output pruned to save context.]`。最新 10 个 assistant 步骤、错误结果、受保护工具
  （`edit`/`write`/`patch`、`subagent`/`task`/`skill`、todo/question、
  `compress`/`squash`/`decompress`、goal 类）以及被活跃压缩 block 隐藏的输出不会被剪。
  已剪调用的 id 单调持久化在 session sidecar 的 `prunedToolCallIds` 中；绝不修改持久
  session entries。设为 `costPrune: false` 可关闭。
- `enabled: false` 关闭扩展。该开关在扩展加载时读取；修改后需重启 Pi。

例如，强制使用 `1m` 档位并开启空闲压缩：

```json
{
  "windowPreset": "1m",
  "idleCompact": {
    "enabled": true,
    "idleMinutes": 29
  }
}
```

## 上游与本 fork 的修改

本仓库是
[kunkun9527/billion-context-pi-lean](https://github.com/kunkun9527/billion-context-pi-lean)
的个人 fork；后者是
[ranxianglei/billion-context-pi](https://github.com/ranxianglei/billion-context-pi)
v0.1.83 的精简 fork。与上游无隶属关系，不承诺支持。

上游资料：

- [kunkun9527/billion-context-pi-lean README](https://github.com/kunkun9527/billion-context-pi-lean#readme)
- [上游 CONFIGURATION.md](https://github.com/kunkun9527/billion-context-pi-lean/blob/main/CONFIGURATION.md)

本 fork 的修改：

- **固定窗口档位**：上游默认值按约 200K 窗口设计。本 fork 改为按 `256k`、`512k`、
  `1m` 三档重新调整，避免大窗口在个位数用量时就开始压缩，也避免摘要预算过小。
  `256k` 保持上游/kernel 默认值。
- **仅用户级配置**：只读取 `~/.pi/acp.json` 和 `~/.pi/acp/packs`，忽略项目级
  `.pi/...` 文件。
- **软 nudge usage 地板**：`compress.minNudgeUsagePct` 在用量低于窗口占比时不注入
  增长层 nudge，压力层和紧急层不受影响。
- **只由主模型写摘要**：摘要由主模型生成；没有独立摘要模型、`compressionModelId`、
  `/acp compact` 或面板中的摘要模型项。未知配置键（如 `compressionModelId`）按忽略处理。
  空闲压缩保留。
- **折叠后重锚**：在最新活跃 block 的摘要渲染时追加提醒，要求重读当前 Unit/任务文件
  并检查 `git status`；由 `compress.reanchor` 配置，不写回存量摘要。
- **按钱修剪工具输出**：当缓存重读费越过重写阈值或缓存已冷时，旧的非受保护工具输出只在
  outbound 视图里替换为简短占位；已剪调用 id 单调持久化在 session sidecar。

其余 ACP 与精简工具面行为均继承自上游，包括手工挑选的上游修复。本 fork 的变更记录
见 [CHANGELOG.md](CHANGELOG.md)。

## 开发

- `src/` 是 Pi 适配运行时；`lean/index.ts` 是 `package.json`（`pi.extensions`）加载的
  入口层。
- `dist/` 是提交的构建产物。Pi 安装 git 包时不会构建，因此源码变更需运行
  `npm run build` 并同时提交 `dist/`。
- 提交前运行 `npm run check`，它会执行两套类型检查、运行时测试、构建和 facade 测试。
- 完成 `npm ci` 与 `npm run build` 后，可运行 `npm run e2e` 执行端到端场景。
- 直接运行单个测试文件时，需要带上
  `--import ./tests/support/isolate-env.ts`，否则会写入真实的 `~/.pi/acp.log`。
- 上游修复采用手工 cherry-pick，不要整体合并上游。

贡献规则见 [AGENTS.md](AGENTS.md)，用户可见变更见 [CHANGELOG.md](CHANGELOG.md)。

## 许可证

MIT。Copyright (c) 2026 ranxianglei 和 kunkun9527；见
[LICENSE](LICENSE)。
