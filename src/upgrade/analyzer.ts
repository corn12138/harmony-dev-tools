import ts from 'typescript';
import { ROUTER_RULE } from './rules';

export interface UpgradeOccurrence { line: number; offset: number }

/** Only static module imports are evidence here; a local object called router
 * and individual calls cannot establish which platform API is being used.
 * ArkTS component bodies are outside this rule's scope; no call equivalence is inferred.
 */
export function analyzeRouterImports(text: string): UpgradeOccurrence[] {
  const source = ts.createSourceFile('analysis.ets', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const occurrences: UpgradeOccurrence[] = [];
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== ROUTER_RULE.sourceModule) continue;
    const literal = statement.moduleSpecifier.getText(source);
    // The parser recovers incomplete imports while typing; recovered strings are not evidence.
    if (literal.length < 2 || literal[0] !== literal[literal.length - 1]) continue;
    const offset = statement.moduleSpecifier.getStart(source);
    occurrences.push({ offset, line: source.getLineAndCharacterOfPosition(offset).line + 1 });
  }
  return occurrences;
}
