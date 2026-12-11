import { describe, expect, it } from 'vitest';
import { assessReadiness, buildSetupSummary, decideOnConnect, hmosPackageFor, isNetworkTarget, newlyConnected, HMOS_RELEASE_TAG } from '../src/device/hmos/readiness';

describe('real-device readiness', () => {
  it('lists every missing step in install order', () => {
    const r = assessReadiness({ targets: [] });
    expect(r.ready).toBe(false);
    expect(r.missing.map((s) => s.id)).toEqual(['hdc', 'hmos', 'device']);
  });

  it('is ready once tools exist and a phone is attached', () => {
    const r = assessReadiness({ hdcPath: '/x/hdc', hmMcpPath: '/x/hm-mcp', targets: ['SN1'] });
    expect(r.ready).toBe(true);
    expect(r.steps.find((s) => s.id === 'device')?.detail).toBe('SN1');
  });

  it('reports only devices that were not attached before', () => {
    expect(newlyConnected(['A'], ['A', 'B'])).toEqual(['B']);
    expect(newlyConnected(['A', 'B'], ['A'])).toEqual([]);
  });

  it('installs binaries only, pinned to the release tag', () => {
    for (const [platform, arch] of [['darwin', 'arm64'], ['win32', 'x64'], ['linux', 'x64']] as const) {
      const cmd = hmosPackageFor(platform, arch).installCommand;
      expect(cmd).toContain(HMOS_RELEASE_TAG);
      expect(cmd).not.toMatch(/--client|-Client/);
    }
  });
});

describe('decideOnConnect', () => {
  const base = { readiness: assessReadiness({ hdcPath: 'h', hmMcpPath: 'm', targets: ['SN1'] }), isHarmonyProject: true, answered: new Set<string>() };

  it('prompts for a newly plugged USB phone in a HarmonyOS project', () => {
    expect(decideOnConnect({ ...base, newTargets: ['SN1'] })).toBe('prompt');
  });

  it('stays quiet outside a HarmonyOS project', () => {
    expect(decideOnConnect({ ...base, isHarmonyProject: false, newTargets: ['SN1'] })).toBe('ignore');
  });

  it('does not ask twice for a phone that was replugged', () => {
    expect(decideOnConnect({ ...base, answered: new Set(['SN1']), newTargets: ['SN1'] })).toBe('ignore');
  });

  it('ignores Wi-Fi targets, IPv4 and IPv6 alike', () => {
    expect(decideOnConnect({ ...base, newTargets: ['192.168.1.8:5555', '[fe80::1]:5555'] })).toBe('ignore');
    expect(isNetworkTarget('FMR0223A01000123')).toBe(false);
  });
});

describe('hmosPackageFor', () => {
  it.each([
    ['darwin', 'arm64', 'harmonyos-use-darwin-arm64.tar.gz', 'macOS（Apple 芯片）'],
    ['darwin', 'x64', 'harmonyos-use-darwin-x86_64.tar.gz', 'macOS（Intel）'],
    ['win32', 'x64', 'harmonyos-use-windows-x86_64.zip', 'Windows（x64）'],
    ['linux', 'x64', 'harmonyos-use-linux-x86_64.tar.gz', 'Linux（x64）'],
  ] as const)('%s/%s downloads %s', (platform, arch, asset, label) => {
    const pkg = hmosPackageFor(platform, arch);
    expect(pkg.asset).toBe(asset);
    expect(pkg.platformLabel).toBe(label);
  });

  it('falls back to a source build where no prebuilt package exists', () => {
    for (const [platform, arch] of [['win32', 'arm64'], ['linux', 'arm64']] as const) {
      const pkg = hmosPackageFor(platform, arch);
      expect(pkg.asset).toBeUndefined();
      expect(pkg.installCommand).toMatch(/^cargo install --locked/);
    }
  });

  it('names the platform build of the HarmonyOS tools that carries hdc', () => {
    expect(hmosPackageFor('darwin', 'arm64').hdcPackage).toContain('ARM');
    expect(hmosPackageFor('darwin', 'x64').hdcPackage).toContain('Intel');
    expect(hmosPackageFor('win32', 'x64').hdcPackage).toContain('Windows');
  });
});

describe('buildSetupSummary', () => {
  it('lists every missing item with the exact package to download, in one message', () => {
    const summary = buildSetupSummary(assessReadiness({ targets: [] }), hmosPackageFor('darwin', 'arm64'));
    expect(summary.message).toBe('真机调试还需准备 3 项');
    expect(summary.detail).toContain('当前电脑：macOS（Apple 芯片）');
    expect(summary.detail).toContain('macOS ARM（Apple 芯片）版');
    expect(summary.detail).toContain('harmonyos-use-darwin-arm64.tar.gz');
    expect(summary.detail).toContain('USB 调试');
    expect(summary.detail).not.toContain('已就绪');
  });

  it('shows what is already prepared and only the phone when tools are installed', () => {
    const summary = buildSetupSummary(
      assessReadiness({ hdcPath: '/x/hdc', hmMcpPath: '/x/hm-mcp', targets: [] }), hmosPackageFor('win32', 'x64'),
    );
    expect(summary.message).toBe('真机调试只差连接手机');
    expect(summary.detail).toContain('✓ HarmonyOS 开发工具（hdc）：/x/hdc');
    expect(summary.detail).not.toContain('harmonyos-use-windows');
  });

  it('explains the source build on unsupported platforms', () => {
    const summary = buildSetupSummary(
      assessReadiness({ hdcPath: '/x/hdc', targets: ['SN1'] }), hmosPackageFor('linux', 'arm64'),
    );
    expect(summary.detail).toContain('暂无预编译包');
  });
});
