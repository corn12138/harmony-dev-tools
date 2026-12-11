export function affectsScan(changedPath: string, rootPath: string, filePath: string | undefined, scope: 'file' | 'workspace'): boolean {
  const normalize = (value: string) => value.replace(/\\/g, '/');
  const root = normalize(rootPath).replace(/\/$/, '');
  const changed = normalize(changedPath);
  if (!changed.startsWith(`${root}/`)) return false;
  const relative = changed.slice(root.length + 1);
  if (relative === 'build-profile.json5') return true;
  if (scope === 'file') return filePath !== undefined && changed === normalize(filePath);
  return relative.endsWith('.ets') && !relative.split('/').some(segment =>
    ['node_modules', 'oh_modules', 'build', 'dist', '.git', '.hvigor'].includes(segment));
}
