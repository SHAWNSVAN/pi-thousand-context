# billion-context-pi-lean（个人 fork）

[English](README.md)

我个人用的 Pi 上下文压缩扩展 fork，按固定窗口档位（`256k` / `512k` / `1m`）
调参。与上游无隶属关系，不承诺支持。

## 上游链

[ranxianglei/billion-context-pi](https://github.com/ranxianglei/billion-context-pi)
v0.1.83（ACP 压缩引擎）→
[kunkun9527/billion-context-pi-lean](https://github.com/kunkun9527/billion-context-pi-lean)
（lean 工具面，常驻约 503 token）→
本 fork（`SHAWNSVAN`）。

工作原理、完整配置参考、token 对比请看
[kunkun9527 上游 README](https://github.com/kunkun9527/billion-context-pi-lean#readme)
和它的
[CONFIGURATION.md](https://github.com/kunkun9527/billion-context-pi-lean/blob/main/CONFIGURATION.md)。
本 README 只列我改了什么。

## 我的修改

上游默认值按 ~200K 窗口调。在大窗口上压缩触发太早（个位数百分比就压），
摘要预算也太小。现在只保留三个固定档位，默认按实际窗口取最近的
`256k` / `512k` / `1m`；用户级 `~/.pi/acp.json` 可用 `windowPreset`
（`auto`、`256k`、`512k`、`1m`）手动指定：

- **`256k`**：上游/kernel 原默认（无 usage 地板，压力 75%，紧急 95%，
  步长 50K，近期区 5 条 / 5K，不保护 read，压缩范围 5K，摘要上限 20K 字符）。
- **`512k`**：固定中间档（usage 地板 20%，压力 70%，紧急 90%，步长 100K，
  minimum benefit 10K，近期区 12 条 / 25K，保护 read，压缩范围 10K，
  摘要上限 30K 字符）。
- **`1m`**：原 1M 重标定（usage 地板 40%，压力 65%，紧急 85%，步长 150K，
  minimum benefit 20K，近期区 20 条 / 50K，保护 read，压缩范围 20K，
  摘要上限 60K 字符）。

`acp.json` 显式值仍覆盖档位默认值。配置和 prompt pack 只读用户级
（`~/.pi/acp.json`、`~/.pi/acp/packs`），项目级 `.pi/acp.json` 和
`.pi/acp/packs` 不再读取。

- **软 nudge 的 usage 硬地板**：`compress.minNudgeUsagePct`
  （面板 "Nudge floor"）——usage 低于该比例时不注入增长层
  nudge；压力层/紧急层不受影响。`0` 为关闭。
- **删除小模型摘要**（`compressionModelId`、`/acp compact`、面板项）。
  我的主模型本身就是便宜档，摘要复用它的 prompt cache，
  单独的摘要模型只增加成本和保真损失。主模型自己写摘要；
  `acp.json` 里旧的 `compressionModelId` 按未知键忽略。
  Idle compact 保留。

- **折叠重锚**：最新活跃 block 的摘要在渲染时尾部追加一行，提醒模型
  继续前先重读当前 Unit/任务文件并核对 git status（摘要只作参考，
  以文件为准）。配置 `compress.reanchor`：不写 = 默认行，`""` = 关闭，
  其他字符串 = 自定义。存量摘要不改写，再折叠不会叠加；零常驻成本。

其余均为上游 lean 行为（含手工挑选的上游修复）；
本 fork 的变更记录见 [CHANGELOG.md](CHANGELOG.md)。

## 安装

```bash
pi install git:github.com/SHAWNSVAN/billion-context-pi-lean
# 或本地 checkout：
pi install .
```

不要和 `billion-context-pi`、`billion-context` 或 kunkun9527 的 lean 版
同时启用，工具和钩子会注册两次。安装后开新 Pi 会话；
`/acp` 看状态，`/acp-config` 改设置。

## License

MIT。Copyright (c) 2026 ranxianglei 和 kunkun9527；见 [LICENSE](LICENSE)。
