# HarmonyOS Dev Tools 重构规格与进度

## 基线

- 起始提交：5ebee6d；插件版本：0.8.3。
- 工作区已有构建、调试、设备、预览、工作区信任和安全相关修改，必须原样保留，不进行 reset 或切分支。
- 重构目标：官方版本与 SDK 能力驱动的 VS Code 开发工具；已有命令 ID、用户配置和可验证工作流保持兼容。
- 完整完成条件：下述各阶段均完成，并取得扩展宿主和真实 SDK / 设备验收证据。单元测试通过不等于完整交付。

## 官方依据（2026-09-08 核对）

- 版本号格式：https://developer.huawei.com/consumer/cn/doc/doccenter-release-notes/version-number-26
- 26.0.0 Release API：https://developer.huawei.com/consumer/en/doc/harmonyos-releases/apidiff-7003
- 升级适配：https://developer.huawei.com/consumer/en/doc/harmonyos-releases/upgrade-adaptation
- 历史版本与行为变更：https://developer.huawei.com/consumer/cn/doc/doccenter-release-notes/apidiff

26.0.0 起使用语义化 API 版本。旧版本的括号 API level 与新版本主、次、修订版本不能混为一种整数模型。支持最新版本不代表本机具备对应 SDK，也不代表应自动提高用户项目最低兼容版本。

## 已实施：版本基础层

- 增加完整 API 版本解析与比较，保留 major/minor/patch。
- 拒绝缺少 API level 的旧版本字符串、非法前后缀、前导零、溢出数字。
- 保留旧整数接口供已有 minApi 元数据消费者使用；新增细分版本规则必须使用完整版本比较。
- 更新已知版本目录到 26.0.0，同时保留模板现有默认值；模板升级依赖实际安装 SDK 与工具链验证。
- 覆盖新版工程被现有兼容检查识别的回归场景。

## 已实施：结构化工程 SDK 解析

- 使用 json5 2.2.3 解析完整配置，忽略注释及无关嵌套字段，不再接受缺少对象括号的配置片段。
- parseProjectSdk 独立保留 compile、target、compatible 的原始值和完整版本，并返回解析错误。
- 支持显式 product 名称选择；多个 product、重复名称、缺失名称匹配不会猜测或跨 product 借用字段。
- 旧版检测接口继续保留，但遇到错误或歧义返回 null；兼容检查提示版本检查被跳过。
- 尚需完成：界面 product 选择与构建上下文共享、各消费者按具体语义采用独立版本、多工作区诊断缓存。
- 验证：全量 61 个文件、970 项测试通过；类型检查及扩展打包通过。

## 后续实施顺序与验收合同

### 1. 工程模型与 SDK 选择

建立 ProjectContext，按 workspace / product / module 持有配置；用 JSON5 解析替代字段正则。分别保留 compile、target、compatible，禁止按优先级合并丢失语义。版本目录记录来源、核对日期、渠道；安装情况单独建模。

验收：注释不影响字段识别；多 product 不串值；无效配置返回明确诊断；整数、括号版本、语义化版本均覆盖；未知版本不自动宣告兼容；不修改用户 SDK 配置。

### 2. 工具链与执行边界

统一 ToolchainResolver 与进程执行服务，将 hvigor、ohpm、hdc、模拟器作为适配器。统一取消、超时、工作目录、参数传递和资源释放，接入已有 workspaceTrust / security 修改。

验收：工具缺失、路径含空格、非可信工作区、取消、异常退出均可解释；多设备命令使用同一明确目标；不存在新引入的 shell 拼接注入。

### 3. 语言能力与迁移

统一 SDK 元数据供补全、悬浮、诊断、文档搜索使用，明确来源及适用版本。替换字符串级 V1/V2 混用判断与废弃 API 判断；扫描范围透明，不把 100 文件上限内结果描述为全工程检查。迁移通过可审阅 WorkspaceEdit 实现。

验收：字符串、注释、不同组件中的装饰器不误报；低版本 API 限制和已废弃 API 有官方依据；复杂迁移不伪装成安全自动替换。

### 4. 构建、运行、调试与预览

以明确的执行状态组织预检、构建、产物选择、安装、启动与调试；面板仅展示状态与分发操作。逐项核查调试、镜像、Inspector 和预览能力，明确模拟渲染与真实 ArkUI 运行的区别。

验收：取消后无遗留进程或转发；失败不会报告启动成功；产物对应选定 product/module；设备切换不会串目标；所有新增监听有释放路径。

### 5. 验证与发布准备

运行单元测试、类型检查、打包、扩展宿主测试。检查本机 SDK 版本并用旧格式工程和 26.0.0 工程分别完成构建；真机或模拟器验证安装、启动、日志、调试及清理。未具备环境的检查明确标为未验证。发布需要独立的明确发布指令。

## 当前验证记录

- 修改前：61 个测试文件、950 项测试通过。
- 版本层修改后：harmonySdk、apiCompatChecker、diagnosticProvider 共 94 项通过。
- lint：未执行成功，现有脚本调用 eslint，但本地未安装该命令。
- 扩展宿主、新 SDK 实际构建、真机／模拟器：尚未验证。

## 接续执行提示

Read the repository instructions and docs/refactor-2026-09.md first. Preserve all existing uncommitted changes. Continue with the structured project and SDK model, keeping compile, target and compatible versions independent. Verify official contracts before changing defaults. Maintain existing command IDs and distinguish unit, extension-host and real SDK/device evidence. Do not claim the full refactor complete until all acceptance stages are verified.
