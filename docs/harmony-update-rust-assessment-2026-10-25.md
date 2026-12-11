# Harmony 插件适配与 Rust 可行性评估

首次评估完成了手动 API 兼容检查和索引调度的针对性改进。Rust 适合承接分析和索引内核，VS Code 命令、界面和设置继续使用 TypeScript。以下保留首次评估时的结果与边界；后续仓颉测试修复、Rust 首个迁移模块和性能实测见 [Rust 内核接入记录](rust-analysis-core.md)。

## 基线与范围

- 核对日期：2026-10-25，America/New_York。
- 仓库：`corn12138/harmony-dev-tools`，插件版本 `0.8.3`。
- 拉取后的 `HEAD` 和 `origin/main` 同为 `5ebee6df18ac8702dbc85c86445c6a8b4899c5a7`，没有待合并提交。
- 当前工作区包含继承的升级顾问、设备、构建、安全和预览改动。本轮仅在既有 `src/tools/apiCompatChecker.ts` 上继续适配，其余继承文件保留。
- 范围为 issue 核查、已证实的新版本配置契约、索引性能问题和 Rust 可行性；不代表完成全部功能页面或设备链路验收。代码未提交、未推送、未发布。

## Issue 状态

| Issue | 现状 | 本轮处理与验收边界 |
| --- | --- | --- |
| [1 构建 wrapper 路径找不到](https://github.com/corn12138/harmony-dev-tools/issues/1) | 仍开放；维护者已有修复说明 | 当前 `src/utils/hvigor.ts` 已检查 wrapper 引用的运行时，并可回退到外部 Hvigor。保留既有实现，回归构建解析测试；没有在提问者工程复验。 |
| [2 编译时索引导致卡死](https://github.com/corn12138/harmony-dev-tools/issues/2) | 仍开放，无补充环境信息 | 源码存在重复全量搜索及构建产物进入索引的路径，已加入防护。模拟事件验证通过，尚不能认定提问者的实际编译环境已经修复。 |

本轮仅读取 issue 和评论，没有发布回复、关闭 issue 或创建 PR。

## 官方版本与本轮适配

此次核实到的最新正式开发套件为 **DevEco Studio 26.0.0 Release，26.0.0.821**。官方说明列出 HarmonyOS 26.0.0 SDK、Hvigor 6.26.4、Node.js 24.14.1 和 modelVersion 26.0.0。这是官方套件组合，不是本机安装情况，也不是旧工程必须升级的要求。[官方新增特性，2026-09-04 更新](https://developer.huawei.com/consumer/en/doc/harmonyos-releases/deveco-studio-new-features-2600)

`compileSdkVersion` 决定编译所用 SDK，`targetSdkVersion` 选择平台行为兼容范围，`compatibleSdkVersion` 决定最低运行版本；配置应满足 `compatible <= target <= compile`。HarmonyOS 工程省略 compile 时可以采用工具链内置 SDK，因此不能用 target 猜测实际编译 SDK。[官方工程配置，2026-10-08 更新](https://developer.huawei.com/consumer/cn/doc/doccenter-deveco-studio/ide-hmos-hvigor-build-profile-app)

本轮实现：

- 手动兼容检查分别使用显式 compile 和 compatible。编译 API 不足报告错误；最低运行版本不足提示核查运行时保护，不声称已分析保护条件。
- SDK 顺序比较保留主、次、补丁版本，支持已有旧格式和 API 26 格式。缺失维度明确跳过；非法配置不会被当作可兼容。
- 多 product 时显式选择；重名产品拒绝猜测，取消后不扫描。检查读取当前未保存文本，读取失败单独报告。
- 源文件扫描排除构建、缓存和依赖目录，报告范围仍是最多 100 个文件和现有元数据规则。
- schema 和悬浮说明修正 SDK 三字段语义，增加 `buildOption.strictMode.apiCompatibilityCheck` 的 `warn` / `error` 选项。该构建选项以 compatible 为比较基准，默认 warn。

这些修改不提高模板或用户工程的 SDK 默认值。自动编辑器诊断等其他消费者尚未统一到按 workspace/product 保存的完整 SDK 上下文；这属于后续工作，不能从手动检查的完成推断为全部语言功能已适配。

## 索引性能改进

`src/project/fileTracker.ts` 与 `src/resource/resourceIndexer.ts` 统一使用 `src/utils/indexing.ts`：

- 同一索引器同时最多执行一轮扫描，后续请求合并后补扫。
- 文件事件合并窗口为 200ms，构建输出、`.hvigor`、`oh_modules`、`node_modules` 和 `.git` 不进入索引。
- 项目索引只存路径与类型，普通内容编辑保留业务事件而不重新查找全部路径。
- 释放时取消排队刷新，在途旧结果不再发布；搜索失败后允许后续事件恢复。

模拟事件测试覆盖 500 次并发重建、7,500 次构建及依赖事件、500 次资源修改、失败恢复和释放期间的回调。并发重建最多一个搜索在途，构建及依赖事件触发零次搜索，资源修改合并为一轮刷新。这里度量的是请求次数，不是用户真实工程的 CPU 降幅。

## Rust 的适用边界

| 模块 | 建议 | 原因 |
| --- | --- | --- |
| 命令、设置、TreeView、Webview、Tasks 和诊断展示 | 保留 TypeScript | VS Code 扩展宿主与 API 的直接适配层；官方语言服务器方案同样保留客户端。 |
| 资源和符号索引、跨文件分析、兼容规则计算 | Rust 候选 | 可通过独立进程隔离 CPU 与内存，接口相对清晰；须先测量。 |
| HDC、Hvigor、安装、模拟器 | 保留当前工具适配，优先修调度 | 耗时主要位于外部工具，换语言不会自动缩短编译或设备操作。 |
| 升级顾问 | 先保留现有 Worker | 已有内存限制、超时和取消；当前 TypeScript AST 仅分析静态 import，迁移不能降低识别准确性。 |

架构依据：[VS Code 扩展宿主](https://code.visualstudio.com/api/advanced-topics/extension-host)、[Language Server 指南](https://code.visualstudio.com/api/language-extensions/language-server-extension-guide)。以上模块划分是结合当前源码的工程判断，不是官方对本插件的结论。

只读合成测量发现，`diagnosticProvider.ts` 的同步 `analyzeText` 处理 5,500 行、约 88KB 文档时，中位耗时约 96ms。环境为 Node 24.12.0、macOS arm64，5 次预热和 25 次采样；没有包含 VS Code、磁盘或真实用户项目，且机器并发影响尾延迟。它说明逐次键入同步全文分析值得优化，不能据此预测 Rust 加速倍数。

下一步按以下顺序推进：

1. **建立可重复基准**：真实大小不同的项目，记录冷启动、全文扫描、连续编辑的 P50/P95、扩展宿主阻塞、峰值内存与包体积。先对诊断事件做合并、文档版本缓存和取消。
2. **统一分析接口**：输入 workspace、URI、文档版本、文本及 product/SDK；输出诊断及位置。过期响应丢弃，关闭项目释放资源。先接现有 TS/Worker 实现，保持命令与配置兼容。
3. **Rust 单模块原型**：先选择资源或符号索引，用独立进程和有版本号的协议接入。与 TS 实现跑同一语料，验证重命名、删除、取消、异常退出、结果一致性及实际开销。
4. **按证据扩大范围**：只有热点指标改善且没有显著启动、内存、包体积回退时扩大迁移；完整 LSP 和 ArkTS 类型语义单独验收。Rust 正则扫描不能替代 ArkTS 编译器语义。

Rust 二进制按扩展宿主平台分发，至少覆盖当前承诺的平台；通常需要 macOS arm64/x64、Windows x64，以及远程 Linux x64/arm64。具体 ARM64 Windows、Alpine 支持必须单独决定和验证。[平台 VSIX](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#platform-specific-extensions)、[Rust 平台支持](https://doc.rust-lang.org/rustc/platform-support.html)

## 验收边界

本轮全量单元与模拟集成测试使用 `pnpm exec vitest run --maxWorkers=1`，67 个文件、1,020 项全部通过。`pnpm exec tsc --noEmit`、`pnpm exec tsc -p tsconfig.e2e.json`、`pnpm build` 和 `git diff --check` 通过。并发运行曾出现既有用例超时，因此最终全量结果采用串行执行，未放宽超时标准。当前未安装 ESLint，不能报告 lint 通过。

真实 VS Code **1.136.1** 宿主回归为 **85 项通过、1 项失败**。失败项是 `test/e2e/suite/cangjie.e2e.test.ts` 的连续 100 次编辑用例，超过原定 20 秒；独立重跑仓颉套件仍是该项超时、补全压力测试通过。未修改其断言或超时，也未确认超时原因，因此宿主完整验收未通过。后续应定位编辑与清理阶段的等待，再决定是否需要产品或测试修复。测试生成的临时仓颉文件已清理。

默认宿主脚本尝试下载 VS Code 1.143.1，本轮取消了该下载并显式使用缓存的 1.136.1 运行同一套已编译测试；不构成 1.143.1 验证。宿主另输出 shell 环境解析超时日志，其是否影响仓颉用例尚未证实。

新版 SDK 的真实构建、签名安装、模拟器或 USB 设备运行、ArkTS 断点及单步，本轮均未执行。现有 `docs/device-run-debug-g0-report.md` 是历史验证记录，其签名和连接问题不能由本次单元测试消除。

现有部分组件与装饰器规则仍基于文本匹配，注释、字符串或同文件不同组件可能导致误报。新增配置与调度适配不代表具备完整 ArkTS 类型服务。

## 接续任务提示

Read the repository instructions and this assessment first. Preserve all inherited uncommitted changes. Establish repeatable real-project performance baselines, then isolate diagnostics and indexing behind a versioned analysis interface. Keep VS Code UI and command integration in TypeScript. Prototype one Rust indexing module only after the baseline is available, compare outputs against the TypeScript implementation, and measure startup, IPC, latency, memory and package size. Preserve cancellation, stale-result fencing and workspace-trust behavior. Do not change SDK defaults or claim real device/debug support without separate evidence. Do not publish or close issues as part of this feasibility work.
