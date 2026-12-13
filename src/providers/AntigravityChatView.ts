import * as vscode from 'vscode';
import { AntigravityChat, readAntigravityChat, resolveChatImage } from '../services/AntigravityHistoryService';

function escape(value: string): string {
  return value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
}

function renderMessage(text: string): string {
  const parts = text.split(/(^\x60{3}[^\r\n]*\r?\n[\s\S]*?^\x60{3}[^\r\n]*)/gm);
  return parts.map((part, index) => {
    if (index % 2) {
      const code = part.slice(part.indexOf('\n') + 1).replace(/^\x60{3}[^\r\n]*$/m, '').trimEnd();
      return `<pre><code>${escape(code)}</code></pre>`;
    }
    if (!part.trim()) return '';
    return `<div class="text">${escape(part.trim()).replace(/\x60([^\x60\r\n]+)\x60/g, '<code>$1</code>')}</div>`;
  }).join('');
}

export async function openAntigravityChat(chat: AntigravityChat): Promise<void> {
  const messages = await readAntigravityChat(chat);
  const references = new Set(messages.flatMap(message => message.uploads));
  const media = new Map(await Promise.all([...references].map(async reference =>
    [reference, await resolveChatImage(chat, reference)] as const)));
  const roots = [...new Map([...media.values()].flatMap(uri => {
    if (!uri) return [];
    const directory = vscode.Uri.joinPath(uri, '..');
    return [[directory.toString(), directory] as const];
  })).values()];
  const panel = vscode.window.createWebviewPanel('glassbox.transcript', chat.title, vscode.ViewColumn.Active, {
    localResourceRoots: roots,
  });
  const turns = messages.map(message => {
    const images = message.uploads.map(reference => {
      const uri = media.get(reference);
      return uri
        ? `<img src="${escape(panel.webview.asWebviewUri(uri).toString())}" alt="Attached image" loading="lazy">`
        : '<small>Attachment unavailable locally</small>';
    }).join('');
    return `<article class="${message.user ? 'user' : 'assistant'}">
      <h2>${message.user ? 'You' : 'Antigravity'}</h2>
      ${images}${renderMessage(message.text)}
    </article>`;
  }).join('');
  const replies = messages.filter(message => !message.user).length;
  panel.webview.html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${escape(panel.webview.cspSource)}; style-src 'unsafe-inline'">
<title>${escape(chat.title)}</title>
<style>
  body { margin: 0; padding: 24px 16px 48px; }
  main { max-width: 820px; margin: 0 auto; }
  header { border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 12px; }
  h1 { margin: 0 0 5px; font-size: 1.35rem; overflow-wrap: anywhere; }
  header p, small { margin: 0; color: var(--vscode-descriptionForeground); }
  header a { display: inline-block; margin-top: 8px; color: var(--vscode-textLink-foreground); }
  .turns { display: grid; gap: 20px; margin: 20px 0; }
  article { min-width: 0; max-width: 100%; }
  article.user { box-sizing: border-box; justify-self: end; max-width: min(88%, 650px); padding: 10px 14px; border: 1px solid var(--vscode-panel-border); border-radius: 8px; background: var(--vscode-editorWidget-background); }
  h2 { margin: 0 0 6px; font-size: .85rem; color: var(--vscode-descriptionForeground); }
  .text { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.55; }
  pre { overflow: auto; padding: 12px; background: var(--vscode-textCodeBlock-background); }
  code { font-family: var(--vscode-editor-font-family), monospace; }
  .text code { padding: 1px 3px; color: var(--vscode-textPreformat-foreground); background: var(--vscode-textCodeBlock-background); }
  img { display: block; max-width: 100%; max-height: 360px; object-fit: contain; margin: 6px 0; }
</style>
</head>
<body><main>
<header><h1>${escape(chat.title)}</h1>
<p>${escape(chat.source)} · ${messages.length} messages</p>
<a href="#end">Jump to latest</a></header>
<div class="turns" aria-label="Conversation">${turns}</div>
${replies === 0 ? '<p>No Antigravity replies were found in this local conversation.</p>' : ''}
<div id="end"></div>
</main></body></html>`;
}
