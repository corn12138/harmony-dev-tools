export interface UpgradeRule {
  id: string;
  category: 'optional-modernization';
  sourceModule: string;
  title: string;
  rationale: string;
  migrationNotes: string;
  evidence: { url: string; checkedAt: string };
  automaticEdit: false;
}

/** Guidance is distinct from deprecation metadata: the existence of a recommended
 * architecture does not establish that an imported API is removed or unsafe.
 */
export const ROUTER_RULE: UpgradeRule = {
  id: 'router-navigation',
  category: 'optional-modernization',
  sourceModule: '@ohos.router',
  title: '可选现代化：评估 Navigation 路由方案',
  rationale: '发现 @ohos.router 静态导入。官方将 Navigation 列为推荐方案；这不是编译错误，也不代表当前应用必须升级。',
  migrationNotes: '迁移涉及路由栈、页面生命周期和参数传递，需要逐页验证。替代接口的最低版本尚未逐项判定，请对照 compatible 版本与官方指南；不提供安全替换结论。',
  evidence: {
    url: 'https://developer.huawei.com/consumer/cn/doc/harmonyos-guides/arkts-router-to-navigation',
    checkedAt: '2026-09-08',
  },
  automaticEdit: false,
};
