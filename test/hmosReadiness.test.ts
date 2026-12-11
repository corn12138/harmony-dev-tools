import { describe, expect, it } from 'vitest';
import { assessReadiness, decideOnConnect, hmosInstallCommand, isNetworkTarget, newlyConnected, HMOS_RELEASE_TAG } from '../src/device/hmos/readiness';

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

  it('pins the install script to the release tag and never registers an AI client', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const cmd = hmosInstallCommand(platform);
      expect(cmd).toContain(HMOS_RELEASE_TAG);
      expect(cmd).not.toContain('--client');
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
