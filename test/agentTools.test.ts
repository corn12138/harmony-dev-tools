import { describe, expect, it } from 'vitest';
import { confirmationFor, hmToolName, prepareAgentArgs } from '../src/device/hmos/agentTools';
import pkg from '../package.json';

describe('hmToolName', () => {
  it('strips the extension prefix', () => {
    expect(hmToolName('harmony_hm_dev_deploy')).toBe('hm_dev_deploy');
    expect(hmToolName('hm_status')).toBe('hm_status');
  });
});

describe('prepareAgentArgs', () => {
  const workspace = { projectRoot: '/w/app', bundle: 'com.example.app' };

  it('fills deploy project and bundle from the workspace', () => {
    expect(prepareAgentArgs('hm_dev_deploy', {}, workspace)).toEqual({
      ok: true, args: { project: '/w/app', bundle: 'com.example.app' },
    });
  });

  it('keeps what the agent passed for deploy', () => {
    const prepared = prepareAgentArgs('hm_dev_deploy', { project: '/other', bundle: 'com.other' }, workspace);
    expect(prepared).toEqual({ ok: true, args: { project: '/other', bundle: 'com.other' } });
  });

  it('refuses deploy outside a HarmonyOS project', () => {
    const prepared = prepareAgentArgs('hm_dev_deploy', {}, {});
    expect(prepared.ok).toBe(false);
  });

  it('does not write screenshots into the extension host cwd by default', () => {
    expect(prepareAgentArgs('hm_screenshot', {}, workspace)).toEqual({ ok: true, args: { save: false } });
    expect(prepareAgentArgs('hm_screenshot', { dir: '/w/shots' }, workspace)).toEqual({ ok: true, args: { dir: '/w/shots' } });
  });

  it('passes other tools through unchanged', () => {
    expect(prepareAgentArgs('hm_elements', { brief: true }, workspace)).toEqual({ ok: true, args: { brief: true } });
  });
});

describe('confirmationFor', () => {
  it('lets reads run without asking', () => {
    for (const tool of ['hm_status', 'hm_elements', 'hm_screenshot', 'hm_debug_logs', 'hm_flow_report']) {
      expect(confirmationFor(tool, {})).toBeUndefined();
    }
  });

  it('asks before deploying and names the bundle', () => {
    expect(confirmationFor('hm_dev_deploy', { bundle: 'com.example.app' })?.message).toContain('com.example.app');
  });

  it('summarises the step kinds the agent wants to run', () => {
    const steps = [{ type: 'tap' }, { type: 'text' }, { type: 'tap' }];
    expect(confirmationFor('hm_run_steps', { steps })?.message).toBe('共 3 步：`tap`、`text`');
  });

  it('only asks for visual taps once there are targets', () => {
    expect(confirmationFor('hm_visual', {})).toBeUndefined();
    expect(confirmationFor('hm_visual', { targets: [[0, 0, 1, 1]] })).toBeDefined();
  });

  it('skips the prompt for a dry-run flow', () => {
    expect(confirmationFor('hm_flow_run', { flow: 'demo/login', dry_run: true })).toBeUndefined();
    expect(confirmationFor('hm_flow_run', { flow: 'demo/login' })).toBeDefined();
  });
});

describe('languageModelTools manifest', () => {
  const tools = pkg.contributes.languageModelTools as { name: string; when: string; inputSchema: { required?: string[] } }[];

  it('never hands lease or screen-share control to the agent', () => {
    const names = tools.map((t) => hmToolName(t.name));
    expect(names).toContain('hm_dev_deploy');
    expect(names).not.toContain('hm_release');
    expect(names).not.toContain('hm_mirror');
  });

  it('only offers the tools in a trusted workspace', () => {
    expect(tools.every((t) => t.name.startsWith('harmony_') && t.when === 'isWorkspaceTrusted')).toBe(true);
  });

  it('lets the agent deploy without knowing the project path', () => {
    expect(tools.find((t) => t.name === 'harmony_hm_dev_deploy')!.inputSchema.required).toEqual([]);
  });
});
