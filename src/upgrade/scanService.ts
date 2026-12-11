import type { UpgradeOccurrence } from './analyzer';

export interface ScanInput { id: string }
export interface ScanIssue { id: string; reason: 'too-large' | 'read-failed' }
export interface ScanReport {
  scanned: number;
  total: number;
  matched: number;
  locations: Array<{ id: string; occurrence: UpgradeOccurrence }>;
  issues: ScanIssue[];
}
export interface ScanDependencies {
  read: (file: ScanInput) => Promise<string | null>;
  analyze: (text: string) => Promise<UpgradeOccurrence[]>;
  cancelled: () => boolean;
  progress: (scanned: number, total: number, skipped: number) => void;
}
export class ScanCancelled extends Error {
  constructor() { super('Scan cancelled'); }
}

/** Analysis errors are fatal, unlike individual unreadable files. A failed worker
 * must never produce a successful report with every file counted as skipped.
 */
export async function scanFiles(files: ScanInput[], deps: ScanDependencies, maxLocations = 200): Promise<ScanReport> {
  const unique = [...new Map(files.map(file => [file.id, file])).values()];
  const report: ScanReport = { scanned: 0, total: unique.length, matched: 0, locations: [], issues: [] };
  const check = () => { if (deps.cancelled()) throw new ScanCancelled(); };
  for (const file of unique) {
    check();
    let text: string | null;
    try { text = await deps.read(file); }
    catch {
      check();
      report.issues.push({ id: file.id, reason: 'read-failed' });
      deps.progress(report.scanned, report.total, report.issues.length);
      continue;
    }
    check();
    if (text === null) {
      report.issues.push({ id: file.id, reason: 'too-large' });
    } else {
      const matches = await deps.analyze(text);
      check();
      report.scanned++;
      report.matched += matches.length;
      const remaining = Math.max(0, maxLocations - report.locations.length);
      report.locations.push(...matches.slice(0, remaining).map(occurrence => ({ id: file.id, occurrence })));
    }
    deps.progress(report.scanned, report.total, report.issues.length);
    await new Promise<void>(resolve => setImmediate(resolve));
  }
  check();
  return report;
}
