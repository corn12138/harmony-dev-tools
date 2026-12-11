import * as path from 'path';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

async function main() {
  const profile = mkdtempSync(path.join(tmpdir(), 'harmony-host-profile-'));
  try {
    const extensionDevelopmentPath = path.resolve(__dirname, '../../../');
    const extensionTestsPath = path.resolve(__dirname, './suite/index');
    const testWorkspace = path.resolve(extensionDevelopmentPath, 'test/fixtures/demo-project');

    const analysisEngine = process.env.HARMONY_TEST_ANALYSIS_ENGINE;
    if (analysisEngine !== undefined) {
      if (!['auto', 'typescript'].includes(analysisEngine)) throw new Error('Invalid test analysis engine.');
      const userDirectory = path.join(profile, 'User');
      mkdirSync(userDirectory, { recursive: true });
      writeFileSync(path.join(userDirectory, 'settings.json'), JSON.stringify({ 'harmony.analysisEngine': analysisEngine }));
    }

    const configuredExecutable = process.env.HARMONY_TEST_VSCODE_EXECUTABLE;
    if (configuredExecutable && !existsSync(configuredExecutable)) {
      throw new Error(`Configured VS Code test executable does not exist: ${configuredExecutable}`);
    }
    const downloadedExecutable = configuredExecutable
      ?? await downloadAndUnzipVSCode(process.env.HARMONY_TEST_VSCODE_VERSION);
    // New macOS bundles use Code; older test-electron releases still return Electron.
    const codeExecutable = path.join(path.dirname(downloadedExecutable), 'Code');
    const vscodeExecutablePath = !existsSync(downloadedExecutable) && process.platform === 'darwin' && existsSync(codeExecutable)
      ? codeExecutable : downloadedExecutable;
    await runTests({
      vscodeExecutablePath,
      extensionDevelopmentPath,
      extensionTestsPath,
      launchArgs: [
        testWorkspace,
        '--disable-extensions',
        // Saved editor state and pending dialogs must not leak from an earlier test run.
        `--user-data-dir=${profile}`,
      ],
    });
  } catch (err) {
    console.error('Failed to run host E2E tests');
    console.error(err);
    process.exitCode = 1;
  } finally {
    rmSync(profile, { recursive: true, force: true });
  }
}

void main();
