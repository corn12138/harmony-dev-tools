import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { NativeAnalysisClient } from '../src/analysis/nativeClient';
import { analyzeRouterImports } from '../src/upgrade/analyzer';
import { NativeUpgradeAnalysisSession } from '../src/upgrade/nativeAnalysisSession';

describe.skipIf(process.env.HARMONY_NATIVE_TESTS !== '1')('native static-import parity', () => {
  const extensionPath = path.resolve(__dirname, '..');
  it('preserves TypeScript import evidence, offsets and fallback semantics over a grammar matrix', async () => {
    const client = new NativeAnalysisClient({ extensionPath });
    const prefixes = ['', '// 中文😀\r\n', '\ufeff/* header 😀 */\u2028', '\n\r\u2029'];
    const declarations = [
      "import r from '@ohos.router';", 'import "@ohos.router";',
      "import * as r from '@ohos.router';", "import type R from '@ohos.router';",
      "import { default as r, type X as Y } from '@ohos.router';",
      "import type from '@ohos.router';", "import r, { X } from '@ohos.router';",
      "import r\nfrom '@ohos.router'\n", "import {} from '@ohos.router';",
      "import r from '@ohos.ro\\u0075ter';", "import 中文 from '@ohos.router';",
      "import r from '@ohos.router' with { type: 'json' };", "import r from '@ohos.router",
      "import r = require('@ohos.router');", "export { default } from '@ohos.router';",
      "const load = import('@ohos.router');", "// import r from '@ohos.router';",
      "const s = `import r from '@ohos.router';`;", "/* unterminated import",
      "import r from './router';", "import r from '@ohos.router'; import other from '@ohos.router';",
    ];
    const bodies = ['', '\n@Component struct Page { build() { Text("hello") } }',
      "\nconst text = 'import';", "\nconst escaped = '\\n';", "\nimport late from '@ohos.router';",
      "\nconst parts = value.split('\\\\'); const digits = /^\\d+$/;", "\nconst han = '\\u4e2d';",
      "\nconst a = 1;\n\\u0069mport late from '@ohos.router';", "\nconst a = 1;\n\\u{69}mport late from '@ohos.router';",
      '\nfunction invalid( {'];
    const documents = prefixes.flatMap(prefix => declarations.flatMap(declaration => bodies.map(body => ({
      id: '', content: prefix + declaration + body,
    })))).map((doc, index) => ({ ...doc, id: String(index) }));
    try {
      const results = await client.analyzeRouterImports(documents);
      expect(results.some(result => result.fallback)).toBe(true);
      expect(results.some(result => !result.fallback && result.occurrences.length)).toBe(true);
      for (let index = 0; index < documents.length; index++) {
        const expected = analyzeRouterImports(documents[index].content);
        const actual = results[index].fallback ? analyzeRouterImports(documents[index].content) : results[index].occurrences;
        expect(actual, documents[index].content).toStrictEqual(expected);
        if (results[index].fallback) expect(results[index].occurrences).toEqual([]);
      }
    } finally { client.dispose(); }
  });

  it('uses the original worker for unsupported source then returns to Rust', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'harmony-native-imports-'));
    const worker = path.join(directory, 'worker.cjs');
    buildSync({ entryPoints: ['src/upgrade/worker.ts'], outfile: worker, bundle: true, platform: 'node', format: 'cjs' });
    const session = new NativeUpgradeAnalysisSession(worker, { extensionPath, canUseNative: () => true });
    try {
      const escaped = "import r from '@ohos.ro\\u0075ter';";
      expect(await session.analyze(escaped)).toEqual(analyzeRouterImports(escaped));
      expect(session.lastOperationBackend).toBe('typescript');
      const supported = "// 😀\r\nimport '@ohos.router';";
      expect(await session.analyze(supported)).toEqual(analyzeRouterImports(supported));
      expect(session.lastOperationBackend).toBe('rust');
    } finally { session.dispose(); rmSync(directory, { recursive: true, force: true }); }
  });
});
