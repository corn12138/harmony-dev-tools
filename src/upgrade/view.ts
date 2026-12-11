import { randomBytes } from 'node:crypto';

export const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export function renderAdvisorShell(folderName?: string, filePath?: string): string {
  const nonce = randomBytes(16).toString('hex');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">body{font-family:var(--vscode-font-family);padding:20px;color:var(--vscode-foreground)}button,select,input{margin:6px;padding:6px;color:var(--vscode-input-foreground);background:var(--vscode-input-background);border:1px solid var(--vscode-input-border)}section{margin:16px 0;padding:12px;border:1px solid var(--vscode-panel-border)}p{line-height:1.6}</style></head><body>
<h2>API 升级建议</h2><p>手动分析，只读建议。继续使用旧 API 不会触发此功能。</p>
<p>工作区：${escapeHtml(folderName ?? '未选择工作区')}<br>当前文件：${escapeHtml(filePath ?? '未打开文件')}</p>
<label>范围<select id="scope"><option value="file">当前文件</option><option value="workspace">当前工作区</option></select></label>
<label>Product 名称<input id="product" placeholder="单 product 可留空"></label>
<button data-action="scan">分析</button><button data-action="cancel">取消</button><button data-action="restore">恢复忽略</button>
<p>仅检查静态 @ohos.router 导入的可选现代化；不检查调用行为，不提供自动替换。工程排除依赖及生成目录，超过 1 MiB 的文件跳过并报告。</p>
<p id="status" role="status">尚未分析。多个 product 时请输入名称；分析后列出可用名称和三种 SDK 版本。</p><main id="results"></main>
<script nonce="${nonce}">const api=acquireVsCodeApi();document.addEventListener('click',e=>{const b=e.target.closest('button');if(b)api.postMessage({action:b.dataset.action,index:b.dataset.index,scope:document.getElementById('scope').value,product:document.getElementById('product').value});});window.addEventListener('message',e=>{document.getElementById('status').textContent=e.data.status;document.getElementById('results').innerHTML=e.data.html;});api.postMessage({action:'ready'});</script></body></html>`;
}
