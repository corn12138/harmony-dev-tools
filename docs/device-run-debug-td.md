# 本地模拟器与 USB 真机运行调试技术设计（TD）

版本：0.1｜日期：2026-09-08｜状态：设计稿，以下新增接口均为拟议合同

需求与排期：[device-run-debug-plan.md](./device-run-debug-plan.md)

## 1. 架构目标

复用现有工程、构建、设备和调试模块，在其上建立统一且可取消的运行编排。命令入口和面板只提交请求、展示事件，不拼接工具参数、不猜测产物、不承担设备选择后的隐式回退。

保持现有 command ID 和配置兼容；用户原有未提交修改必须保留。新服务逐条接管命令，不一次性重写全部实现。升级建议继续保持独立、手动、只读。

## 2. 当前需要处理的风险

| 源码位置 | 当前可观察实现 | 设计要求 |
| --- | --- | --- |
| src/build/buildAndRun.ts / buildAndRun | 串行构建、安装、启动，完成后可异步打开 Inspector | 状态必须对应已确认结果；Inspector 失败不能伪装已打开 |
| src/utils/projectMetadata.ts / findBuiltHapFiles | 全工程扫描 build 输出目录 | 产物绑定 product/module/构建请求，不按全局首个 HAP 推断 |
| src/utils/projectMetadata.ts / readEntryAbility | 扫描 entry 模块并返回匹配入口 | 只解析选定模块的配置 |
| src/build/buildAndRun.ts / launchApp | 包含同步 bundleName 到签名的修复路径 | 运行流程不得自动修改应用身份；修复单独预览、单独授权 |
| src/debug/debugProvider.ts / handleLaunch | 转发默认 9230，执行 aa 调试启动并请求 pwa-chrome attach | 端点、协议和源码映射由 G0 证明；布尔启动结果不是断点成功 |
| src/debug/debugProvider.ts / handleDisconnect | 按配置端口删除转发 | 记录实际设备与本会话资源，只释放自己创建的映射 |
| src/device/launchEmulatorAndRun.ts | 模拟器就绪后交给 buildAndRun | 保留调用入口，最终复用统一 RunCoordinator |

以上是当前工作区源码观察，不是正式运行验收结果。

## 3. 分层与依赖

```mermaid
flowchart TD
  UI[命令 / 设备树 / 状态视图] --> RC[RunCoordinator]
  RC --> PC[ProjectContextResolver]
  RC --> TC[ToolchainResolver]
  RC --> DM[DeviceSessionManager]
  RC --> BS[BuildService]
  RC --> DS[DeployService]
  RC --> DB[DebugSessionManager]
  DM --> EM[EmulatorAdapter]
  DM --> HD[HdcAdapter]
  BS --> HV[HvigorAdapter / OHPM 检查]
  DS --> HD
  DB --> HD
  DB --> DA[经验证的 ArkTS DebugAdapter]
  EM --> PR[ProcessRunner]
  HV --> PR
  HD --> PR
```

日志服务订阅 runId/deviceId/bundleName 事件；所有进程执行汇入 ProcessRunner。DebugAdapter 的具体实现选择由 G0 决定，不预设 pwa-chrome 能覆盖 ArkTS。

## 4. 核心合同

以下类型用于约束实现，不要求复制成单一大文件。

```ts
interface RunRequest {
  workspaceUri: string;
  product: string;
  module: string;
  mode: 'run' | 'debug';
  buildMode: 'debug';
  target: { kind: 'usb'; deviceId: string }
        | { kind: 'emulator'; instanceId: string };
}

interface RunContext {
  runId: string;
  request: Readonly<RunRequest>;
  bundleName: string;
  abilityName: string;
  sdk: { compile?: ApiVersion; target?: ApiVersion; compatible?: ApiVersion };
  toolchainId: string;
  configurationFingerprint: string;
}

interface DeviceSession {
  deviceId: string;
  transport: 'usb' | 'emulator';
  apiVersion?: ApiVersion;
  state: 'discovered' | 'authorization-required' | 'ready' | 'offline';
  emulatorInstanceId?: string;
}

interface BuildArtifact {
  runId: string;
  product: string;
  module: string;
  buildMode: 'debug';
  hapPath: string;
  sha256: string;
  bundleName: string;
  mappingFiles: string[];
  configurationFingerprint: string;
}

interface RunFailure {
  runId: string;
  stage: string;
  code: string;
  message: string;
  retryable: boolean;
  recoveryActions: string[];
}
```

ApiVersion 复用完整版本模型，不能只保存 major。deviceId 只在用户选定或模拟器实例被明确映射后写入，不从设备列表任取第一项。

## 5. 工程上下文与工具链

### 工程解析

- 使用 JSON5 解析器，分别读取 app.products、modules、选定模块 module.json5 和 AppScope/app.json5。
- compile/target/compatible 独立保留；缺少字段时按已验证的工具链规则处理，禁止简单按优先级混为一个版本。
- 单一有效 product/module 可以默认选中；多个候选显示选择器。名称存在但配置无效时不回退其他候选。
- 运行开始冻结上下文；运行中切换侧栏设备不改变当前 runId 的目标。
- 配置文件变化使构建上下文失效：部署前再次验证 fingerprint；若不一致，终止并要求重新运行。
- 未保存文件策略通过明确的运行选项确定，不静默保存，不让后台构建假称包含缓冲区改动。

### 工具解析

保留当前“显式配置 → 配置搜索目录 → PATH → 常见位置”的优先规则，结合当前项目 wrapper 及兼容性校验。每个工具记录实际路径、版本、来源、探测结果。路径存在不代表工具可执行或与工程兼容。

预检默认只读：不自动安装 OHPM 依赖、切换 SDK 或更新 wrapper。缺依赖时提供单独操作。账号密码和证书密钥不得进入普通日志、事件或持久化运行记录。

## 6. 运行状态机

```mermaid
stateDiagram-v2
  [*] --> Resolving
  Resolving --> PreparingTarget
  PreparingTarget --> Building
  Building --> ValidatingArtifact
  ValidatingArtifact --> Installing
  Installing --> Launching
  Launching --> Running
  Launching --> Attaching: 调试模式
  Attaching --> DebugReady
  Running --> Cleaning: 停止
  DebugReady --> Cleaning: 断开
  Resolving --> Cleaning: 失败/取消
  PreparingTarget --> Cleaning: 失败/取消
  Building --> Cleaning: 失败/取消
  ValidatingArtifact --> Cleaning: 失败/取消
  Installing --> Cleaning: 失败/取消
  Launching --> Cleaning: 失败/取消
  Attaching --> Cleaning: 失败/取消
  Cleaning --> [*]
```

清理结束返回结构化 terminal outcome：completed / cancelled / failed，失败阶段和原始原因不被清理错误覆盖。

约束：同一 workspace 的构建串行；同一 deviceId + bundleName 的部署/调试互斥。重复点击复用状态视图并提示已有任务，不创建第二条链路。不同工程并发在首期不承诺，避免全局配置与设备状态竞争。

取消令牌贯穿预检、设备等待、构建、部署和 attach；每个 await 后校验 runId 有效性，丢弃旧任务迟到结果。取消不等于回滚已安装包，必须显示当前停止位置；不自动卸载或清除应用数据。

## 7. 模拟器与 USB

### 模拟器

1. 从已有 EmulatorManager 获得实例及工具路径，记录版本布局。
2. 已运行则验证实例与 HDC 目标映射，不按“唯一在线设备”直接推断。
3. 未运行则启动并记录子进程所有权。
4. 分别等待 HDC 在线、shell 可用与必要的启动能力；就绪失败显示是哪一步。
5. 取消等待只终止本插件此次启动且可确认所有权的进程；复用实例保持运行。

首期只管理已安装镜像。镜像缺失、架构不匹配等问题给出准备步骤，不触发下载。

### USB

使用 HDC 设备发现与指定目标参数。未授权、离线、未知状态分别展示；设备侧授权由用户完成。HDC 输出格式解析通过不同工具版本的记录样本测试，无法识别时返回 unknown。

预检时读取设备 API；读取失败不伪装匹配。安装前和启动前复核 deviceId；断连立即取消，不切换同型号或新出现的设备。

## 8. 构建、签名与部署

BuildService 接受冻结上下文，通过 HvigorAdapter 生成明确的 product/module/buildMode 参数。参数合同在 G0 对照当前版本帮助验证；不在 TD 中把未确认 CLI 参数写为既定标准。

优先使用工具提供的产物信息；不支持时仅在选定模块与 product 对应目录解析。支持增量构建复用产物，但必须证明对应此次成功构建、配置指纹和选定目标；不强制要求 mtime 更新，也不因目录中存在旧 HAP 就认定构建成功。

部署前核对产物、包名、debug 模式、设备 API 和签名材料。证书不匹配时停止，不能自动修改 bundleName。权限不够、签名过期、版本不兼容分别形成错误代码。

安装成功和启动成功分别确认。启动通过命令结果与平台可用的进程/Ability 状态验证；示例工程额外验证唯一业务标记。UI Inspector 或日志面板属于可选后续动作，其失败单独报告，不抹掉运行结果。

默认不自动卸载、不清数据、不重签名。安装重试只有在确认幂等、错误类型允许且不改变目标时执行，首期最多一次并记录原因。

## 9. 调试能力关卡

### G0 实验合同

对模拟器和 USB 真机各准备一个 debug 示例：入口处可控断点、局部变量、两层函数调用及异步任务。记录工具版本与产物/映射文件。

必须取得：

1. 实际调试服务启动方式、设备端点发现方式、协议握手记录。
2. 至少一个源码断点的绑定结果，以及执行到该行后的 stopped 事件。
3. 栈帧源码路径、局部变量值、单步与继续的真实结果。
4. detach 后应用和转发状态，下一次 attach 能再次成功。

若当前浏览器调试适配器满足这些条件，封装成明确受支持的适配器；若只支持 WebView，不将其归为 ArkTS 调试。若需自定义 DAP bridge，先核实底层协议及分发条件再重估工作量。未证实的调试能力在 UI 中标为不可用/实验性，不能自动降级后报成功。

### DebugSessionManager

- 以 runId/deviceId/bundleName 绑定实际端点；动态选择本地空闲端口，禁止默认删除其他会话占用的转发。
- 保存 LocalSource → RuntimeSource 的映射，支持工作区路径、构建输出路径及 source map；映射缺失显示断点未绑定原因。
- 对 initialize/launch/attach、setBreakpoints、threads、stackTrace、scopes、variables、continue、next、stepIn、stepOut、disconnect 逐项验收；声明不支持的能力不得假响应成功。
- 区分 adapter-started、transport-connected、debug-ready、breakpoint-bound、stopped。会话启动返回 true 仅对应第一步。
- 退出、断连、超时、异常均交给同一资源清理路径，不靠用户再次点击停止才能释放资源。

## 10. ProcessRunner 与资源所有权

ProcessRunner 输入结构化 executable、argv、cwd、经过筛选的 env、timeout 和取消令牌。优先直接 spawn；确需设备 shell 时使用统一转义和严格参数来源。进程启动、stdout/stderr、退出码、取消、超时形成明确事件。

建议初始可配置超时：工具探测 5 秒、模拟器就绪 180 秒、构建 300 秒、安装 120 秒、启动 30 秒、调试握手 30 秒。它们是初始策略，G0/G1 根据实测校准，不是官方时限。

RunResources 保存子进程、转发、调试会话、日志订阅。清理幂等并按逆序执行；只移除本 runId 创建的资源。保留用户手动启动的模拟器，不关闭全局 HDC 服务。

日志默认只保留当前会话内存/输出通道；用户手动导出时脱敏。错误按 stage/code 分组，不上传源码、签名材料或设备标识。

## 11. 实现顺序与文件迁移

| 工作项 | 接入现有文件 | 新职责/验收 |
| --- | --- | --- |
| T0 版本及协议探针 | debugProvider、emulatorManager、real smoke | 输出验证矩阵与 G0 结论 |
| T1 ProjectContextResolver | harmonySdk、projectMetadata、preflight | product/module/入口/SDK 一致 |
| T2 ProcessRunner 与资源记录 | hdc、hvigor、terminalRunner | 取消、超时、转义、清理 |
| T3 DeviceSessionManager | devices、emulatorManager | 精确选定 USB/模拟器目标 |
| T4 Build/DeployService | buildAndRun、runner | 产物身份、签名、安装与启动确认 |
| T5 RunCoordinator | buildAndRun、launchEmulatorAndRun、extension | 统一状态机与重复请求处理 |
| T6 DebugSessionManager | debugProvider | 仅在 G0 通过后实现协议适配 |
| T7 UI 和验收矩阵 | actions、controlCenter、treeView、test/e2e | 可解释失败与完整验证记录 |

先让现有命令委托新服务，保留兼容包装层和返回结构；所有调用者迁移完毕后再删除重复路径。TD 不授权发布或变更用户项目配置。

## 12. 验证矩阵

| 测试层 | 重点 | 必须记录 |
| --- | --- | --- |
| 纯逻辑/单元 | 配置选择、版本、产物身份、错误分类、状态机 | 取消各阶段、迟到结果、多目标不串线 |
| 工具替身集成 | 进程退出、超时、设备输出、端口所有权 | 故障时不虚报成功；不调用危险回退 |
| VS Code 宿主 | 命令路由、状态、调试事件、焦点和保存行为 | 实际宿主版本；无隐式运行/修改 |
| 真实模拟器 | 冷启动、复用、构建安装、日志、停止、断点 | 版本矩阵、运行标记和调试证据 |
| USB 真机 | 未授权/授权、拔线、多设备、签名和断点 | 错误恢复、目标一致性、资源清理 |

执行入口：pnpm exec vitest run、pnpm exec tsc --noEmit、pnpm build、pnpm test:e2e:host。真实 smoke 使用仓库当前 runner 的独立环境配置；执行前检查实际脚本，不将宿主测试当作 real smoke。lint 当前缺少 ESLint 依赖，需独立修复后才可列为通过。

验收记录每次包含：提交与未提交 diff 标识、系统/工具/设备版本、工程与产物哈希、请求目标、各阶段结果、失败和清理结果、脱敏日志位置。未具备设备或证书的项为 Blocked，不是 Pass。

当前 G0 证据与阻塞见 [验证报告](./device-run-debug-g0-report.md)。编译与未签名打包已完成；签名、稳定连接和调试门槛未通过。

## 13. 执行交接提示

Read repository instructions first, then docs/device-run-debug-plan.md and docs/device-run-debug-td.md. Preserve all uncommitted changes. Start with G0: verify one emulator and one USB device, record exact toolchain versions, and prove actual ArkTS breakpoint binding, stopping, variables and stepping before committing to a debug adapter. Keep run and debug acceptance separate. Reuse existing commands while moving execution into immutable project/device contexts and a cancellable coordinator. Do not silently change bundle names, SDKs, signing material, save files, uninstall apps or clear data. Report mock, VS Code host and real-device evidence separately. If the debug protocol gate fails, document the evidence and re-estimate that stage rather than claiming browser debugging proves ArkTS support.
