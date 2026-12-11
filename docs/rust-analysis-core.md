# TypeScript 界面层与 Rust 分析内核

2026-10-26 后续优化和最新验收见 [通信与增量索引性能验证](rust-performance-2026-10-26.md)。当前仍默认 TypeScript；下文的性能数字、二进制大小及测试数量为 2026-10-25 首次接入记录。

更新日期：2026-10-25（America/New_York）。本次完成资源 JSON 分析和项目文件分类的独立 Rust 内核，并接入现有资源索引器与项目文件索引器。命令、设置、TreeView、补全、悬浮、诊断展示以及文件系统访问继续由 TypeScript 负责。

## 运行方式与兼容约束

- `harmony.analysisEngine` 默认 `typescript`。设置为 `auto` 后，仅在可信工作区且当前扩展宿主平台的随包二进制存在时使用 Rust。
- 二进制固定在 `dist/native/<platform>-<arch>/harmony-core`（Windows 为 `.exe`），不接受工作区提供的执行路径，启动不经过 shell。远程环境按远程扩展宿主平台选择。
- 内核懒启动并复用。协议不兼容、进程退出、响应错误或 5 秒超时会结束自有进程，本次激活期间回退到 TS，避免反复启动。
- 单次输入超限只回退该请求。非标准资源 JSON、JS 特殊数值或无法等价表示的字符按文档回退，保留已有部分结果、重复名称覆盖顺序及缺失字段行为。
- 发布资源和项目索引前仍校验扫描是否有效；关闭索引器或扩展后不发布旧结果。原文件 URI、最终去重、路径排序及文件事件继续由 TS 负责。
- 切换到 `typescript` 后，下次分析请求会释放已启动的内核；扩展关闭时也会释放。受限工作区不会启动进程。
- 本次未迁移 ArkTS 类型诊断、SDK/设备命令或升级顾问 Worker。原有功能仍通过原接口访问索引结果。

TS 接口位于 `src/analysis/`，Rust 位于 `native/harmony-core/`。JSONL v1 协议只传计算输入与结果，不允许内核访问文件、网络或执行命令；8 MiB 帧限制、32 个待处理请求上限、50,000 个路径/条目及 5,000 个文档上限控制通信规模。资源读取每 32 个文件或约 512 KiB 分批，单个大文件仍受协议限制并可回退。

## 构建与验证入口

```sh
pnpm build                         # 仅构建 TS，无需 Rust 工具链
pnpm build:native                  # 编译当前宿主的 release 内核
pnpm build:all                     # TS + 当前宿主内核
pnpm test:native                   # Rust 单元与进程协议测试
pnpm test:native:integration       # 构建真实内核并与 TS 对照
pnpm exec vitest run --maxWorkers=1
pnpm benchmark:analysis            # 需要先 build:native
```

构建脚本也接受明确的 Rust target，例如 `node scripts/build-native.cjs aarch64-apple-darwin`，不会将交叉编译产物伪装成本机平台；对应工具链和链接环境需事先准备。当前仅验证 macOS arm64，其他平台尚未完成原生构建/运行验收。普通 TS 构建仍可工作，缺少二进制的平台使用 TS。

真实宿主回归支持 `HARMONY_TEST_VSCODE_EXECUTABLE` 或 `HARMONY_TEST_VSCODE_VERSION`，以及 `HARMONY_TEST_ANALYSIS_ENGINE=auto|typescript`。每次使用独立临时用户目录。`HARMONY_TEST_GREP` 可筛选测试，默认运行完整套件。

## 仓颉与压力测试修复

仓颉用例改为独占临时文件，按 URI 保存、关闭并删除自己的文件，验证 100 次编辑全部成功、最终全文和文档版本；补全压力用例验证每次返回有效补全。没有扩大原超时限制。

ArkTS 压力测试同样隔离文件，避免共享文档配合全局撤销造成后续用例污染；格式化和导入整理命令使用自己的文档。诊断等待改为依据最终文本的实际诊断事件。大文件用例检查真实 2,000/10,000 行，并校验诊断内容。

宿主中实测 `showTextDocument` 返回后，目标文件虽已成为活动标签，`activeTextEditor` 仍可能持续是先前环境检查的输出面板；后台窗口中的聚焦命令也不能保证切换成功。测试先关闭底部面板，再用非预览标签明确请求编辑器焦点，并按活动编辑器事件确认目标 URI 后操作，避免嵌套文档被预览标签替换及焦点未同步。Mocha 超时不会取消原异步任务，因此一次超时后的补全失败可能是级联现象。仓颉原用例单独重跑也曾通过，不能将全部历史超时断言为同一个已证实的产品死锁。

## 性能实测与默认值

本机 macOS arm64、Node 24.12.0，3 次预热、20 次采样；以下是合成输入的完整调用耗时，包含通信，不包含磁盘读取、VS Code 渲染及诊断。机器存在其他负载，尾延迟只作为本次记录。

| 任务 | TS P50 / P95 | Rust P50 / P95 | Rust 首次调用 |
| --- | --- | --- | --- |
| 10,000 个路径分类 | 58.51 / 183.55 ms | 201.55 / 449.17 ms | 152.75 ms |
| 32 文件、6,400 条资源 | 4.89 / 28.17 ms | 155.99 / 680.06 ms | 287.28 ms |

此切片未证明端到端加速。路径分类的同步调用部分 P95 从 183.54 ms 降到 45.04 ms，但响应解码仍在 Node 中执行，这不是总事件循环阻塞指标；资源解析的同步部分也没有改善。因此保留 TS 默认值，Rust 接入可显式启用，不以更换语言声称性能提升。

后续扩大迁移应选择经真实工程确认的计算热点，减少重复编码与结果复制，并补充扩展宿主总阻塞、内存峰值、冷启动与多平台打包对照。完整 ArkTS 语义和 LSP 迁移需要单独验收。

## 验证记录

- 单元及模拟集成回归：69 个测试文件、1,051 项通过；原生二进制对照在单独入口运行。
- Rust：15 项测试通过；真实 release 二进制与 TS 的 7 项对照通过，包括资源与项目索引器的实际接入、重复覆盖、Unicode/Windows/根路径、异常文档、并发关联、超限回退和释放。
- `tsc --noEmit`、E2E TypeScript 编译、`pnpm build`、Rust 格式检查和差异空白检查通过。
- 打包清单包含扩展、Worker 和当前平台的 508,144 字节 Rust 二进制，排除了 Rust 源码/构建缓存、脚本及编译后的宿主测试。未发布 VSIX。
- VS Code 1.136.1 最终源码、无临时调试日志的完整宿主回归连续通过：显式 `auto` 为 **86/86（54 秒）**，显式 `typescript` 为 **86/86（56 秒）**。auto 运行的输出日志确认 `bundled Rust core active`。
- 仓颉 100 次编辑在两种模式分别为 **1,813 / 1,891 ms**，100 次补全分别为 **286 / 313 ms**，原 20/30 秒限额及逐次有效性断言保留。没有在原始 20 秒超时发生时捕获完整阶段日志，因此本次结果证明已修复的测试状态污染及最终回归通过，不把某个单一因素断言为全部历史超时的确定原因。
- 两轮结束后共享 fixtures 无修改，临时测试目录、独立用户目录及测试进程均已清理。对照本轮开始时的 68 个已有改动文件快照，除明确接入或补充验证的文件外无额外变化。

本机证据：`/tmp/harmony-rust-unit.log`、`/tmp/harmony-native-integration.log`、`/tmp/harmony-host-final-auto-fixed.log`、`/tmp/harmony-host-final-auto-fixed-engine.log`、`/tmp/harmony-host-final-typescript.log`、`/tmp/harmony-analysis-benchmark.json`。临时日志不随扩展分发，也不作为长期归档保证。

真实 SDK 构建、设备安装、模拟器/USB 运行及断点调试不在本次验收范围；代码未提交、推送或发布。
