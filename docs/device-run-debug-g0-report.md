# G0 本机运行与调试验证记录

日期：2026-09-08。基线：5ebee6d 加当前未提交改动。结论：部分验证，G0 未通过。

## 实测环境

| 组件 | 本机版本 |
| --- | --- |
| DevEco Studio | 6.0.2.642 |
| SDK | HarmonyOS 6.0.2.130 / API 22 / Release |
| HDC | 3.2.0c |
| Hvigor core / ohos plugin | 6.22.3 / 6.22.3 |
| Emulator | 6.0.2.200 |
| 模拟器实例 | Pura 90 Pro Max，phone_all_arm，API 22 |

这是本机验证组合，不表示它是当前官方最新版本。

## 验证结果

| 检查 | 结果与边界 |
| --- | --- |
| 模拟器进程启动 | 已启动本机既有实例；不是插件命令端到端验收 |
| HDC 连接 | 显式 tconn 127.0.0.1:5555 后曾返回 Connect OK，设备参数查询返回 API 22 |
| 连接稳定性 | 未通过：后续 targets 为空，最后重连失败；不能据单次成功认定就绪稳定 |
| ArkTS 编译 | 隔离工程 CompileArkTS 完成 |
| HAP 打包 | PackageHap、PackingCheck 完成，产生 unsigned HAP |
| 签名 | Blocked：SignHap 返回 00303242，Signature material verification failed / Unsupported state or unable to authenticate data |
| 安装与应用启动 | 未执行，不能以 unsigned HAP 视为可运行交付 |
| USB 真机 | Blocked：未获得已授权 USB 设备验证证据 |
| ArkTS 断点、变量、单步 | 未验证；pwa-chrome 会话启动不能替代协议验收 |

隔离目录：`/var/folders/kp/tc1nvl1n5w98dhhsytld3ckc0000gn/T/harmony-g0-dTpsMf/harmony-real-smoke-workspace`。目录可能被系统清理，不能作为长期测试 fixture。

产物：`entry/build/default/outputs/default/entry-default-unsigned.hap`。
SHA-256：`8134d2a18b92b580d8625efd6492d139827772c8d9818d48a64e5ad973ac9185`。

## 构建组合与开发者操作边界

成功推进到签名前的组合：隔离副本 modelVersion 为 6.0.2，Hvigor core/plugin 为 6.22.3；compile/target 为 6.0.2(22)，compatible 保留 6.0.0(20)。使用同一项目缓存中的 core 入口运行 assembleHap，module=entry@default、product=default、buildMode=debug、no-daemon。

modelVersion 是工程模型版本，不能直接等同于 Hvigor 包版本。正式工具链解析需要独立处理二者，并验证 core/plugin 来自兼容的依赖实例。上述直接入口调用仅用于定位阻塞，不作为正式 wrapper 接入已完成的证据。

仅隔离副本设置临时 npm userconfig，未更改全局 registry 或用户工程。签名材料不写入本报告；隔离 build-profile 权限为 0600。没有卸载应用、清除数据或修改开发者源工程配置。

本次启动的模拟器在收尾检查时已无匹配进程；未关闭全局 HDC 服务。模拟器退出原因尚未定位。

## 已落地的验收基础修复

`test/e2e/realSmokeSetup.ts` 现在只在无执行错误且 exitCode=0 时认定探测通过；超时/启动失败与依赖安装失败分别分类，避免误报 SDK 就绪或将依赖故障诊断为 SDK 损坏。

验证：`pnpm exec vitest run test/realSmokeSetup.test.ts`，22 项通过；`pnpm exec tsc -p tsconfig.e2e.json` 与 `git diff --check` 通过。未重跑完整单测或宿主测试，也未获得插件完整运行链路证据。

## 下一步与验收门槛

1. 使用经 DevEco 成功签名构建的测试工程，验证同一工具链的签名输出；不要求用户传递证书密码。
2. 查明模拟器退出/掉线原因，验证冷启动、持续在线和复用，再安装并确认应用进程与运行日志。
3. 接入授权 USB 真机，验证同一选定目标的安装启动、拔线恢复和签名匹配。
4. 单独验证 ArkTS 源码断点绑定、命中、变量与单步，取得证据后再决定调试适配实现。

原方案工期仍为条件估算；签名和协议门槛未通过前，不承诺可靠调试的完成日期。
