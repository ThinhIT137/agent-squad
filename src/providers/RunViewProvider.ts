import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import { HistoryDraft, OrchestratorController } from '../app/OrchestratorController';
import { resolveChatImage } from '../services/AntigravityHistoryService';
import { isRoleId, RoleId } from '../types/agent';

interface ComposerActions {
  focus(target: 'workflow' | 'agents' | RoleId): void;
  history(role?: RoleId): Promise<void>;
}

export class RunViewProvider implements vscode.WebviewViewProvider {
  private sidebar?: { view: vscode.WebviewView; composer: ComposerActions };
  private editor?: { panel: vscode.WebviewPanel; composer: ComposerActions };

  constructor(private readonly controller: OrchestratorController) {}

  private showConsole(): ComposerActions {
    if (this.editor) {
      this.editor.panel.reveal();
      return this.editor.composer;
    }
    if (this.sidebar) {
      this.sidebar.view.show(false);
      return this.sidebar.composer;
    }
    const panel = vscode.window.createWebviewPanel(
      'glassbox.console', 'GlassBox Agent Console', vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    const composer = this.attach(panel, listener => panel.onDidChangeViewState(listener));
    this.editor = { panel, composer };
    panel.onDidDispose(() => { this.editor = undefined; });
    return composer;
  }

  async focusComposer(): Promise<void> {
    this.showConsole().focus('workflow');
  }

  async openHistory(): Promise<void> {
    await this.showConsole().history();
  }

  async openAgents(target?: RoleId): Promise<void> {
    this.showConsole().focus(target ?? 'agents');
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const composer = this.attach(view, view.onDidChangeVisibility);
    this.sidebar = { view, composer };
    view.onDidDispose(() => {
      if (this.sidebar?.view === view) this.sidebar = undefined;
    });
  }

  private attach(
    view: Pick<vscode.WebviewView, 'webview' | 'visible' | 'onDidDispose'>,
    onVisibility: (listener: () => void) => vscode.Disposable,
  ): ComposerActions {
    view.webview.options = { enableScripts: true, localResourceRoots: [] };
    view.webview.html = render(view.webview.cspSource);
    let ready = false;
    let refreshing = false;
    let previous = '';
    let focusTarget: 'workflow' | 'agents' | RoleId | undefined;
    type InlineDraft = {
      prompt: string;
      title: string;
      messages?: { user: boolean; text: string; images: (string | null)[] }[];
    };
    const selections = new Map<RoleId | undefined, HistoryDraft>();
    const imageRoots = new Map<RoleId | undefined, vscode.Uri[]>();
    const drafts = new Map<RoleId | undefined, InlineDraft>();
    const updateImageRoots = () => {
      const roots = new Map([...imageRoots.values()].flat().map(uri => [uri.toString(), uri]));
      view.webview.options = { enableScripts: true, localResourceRoots: [...roots.values()] };
    };

    const sendDrafts = () => {
      if (!ready || !view.visible) return;
      for (const [role, draft] of drafts) {
        void view.webview.postMessage({ draft, role });
      }
      drafts.clear();
    };
    const history = (role?: RoleId) => this.controller.openHistory(async selection => {
      const { prompt, title, conversation } = selection;
      const references = new Map<string, vscode.Uri | undefined>();
      if (conversation) {
        const uploads = new Set(conversation.messages.flatMap(message => message.uploads));
        for (const upload of uploads) {
          references.set(upload, await resolveChatImage(conversation.chat, upload));
        }
      }
      imageRoots.set(role, [...references.values()].flatMap(uri => uri ? [vscode.Uri.joinPath(uri, '..')] : []));
      updateImageRoots();
      selections.set(role, selection);
      drafts.set(role, {
        prompt, title, messages: conversation?.messages.map(({ user, text, uploads }) => ({
          user, text, images: uploads.map(upload => {
            const uri = references.get(upload);
            return uri ? view.webview.asWebviewUri(uri).toString() : null;
          }),
        })),
      });
      sendDrafts();
    });

    const refresh = async () => {
      if (!ready || !view.visible || refreshing) return;
      refreshing = true;
      try {
        const { config, state, testFirst } = this.controller;
        const roles = await Promise.all(config.roles.map(async ({ role, title, engine, status }) => ({
          role, title, engine, status, skill: this.controller.selectedSkill(role),
          log: await this.controller.readLog(role, true),
        })));
        const snapshot = {
          roles,
          running: Boolean(state.active),
          pending: state.pending?.role,
          handoff: state.pending?.handoff,
          testFirst: testFirst && {
            stage: testFirst.stage, round: testFirst.round, done: testFirst.done, blocked: testFirst.blocked,
          },
        };
        const signature = JSON.stringify(snapshot);
        if (signature !== previous) {
          previous = signature;
          await view.webview.postMessage(snapshot);
        }
        sendDrafts();
        if (focusTarget) {
          const focus = focusTarget;
          focusTarget = undefined;
          await view.webview.postMessage({ focus });
        }
      } catch (error) {
        await view.webview.postMessage({ error: error instanceof Error ? error.message : String(error) });
      } finally {
        refreshing = false;
      }
    };

    const messages = view.webview.onDidReceiveMessage((message: {
      action?: unknown; value?: unknown; role?: unknown; testFirst?: unknown; useHistory?: unknown;
    } | null) => {
      if (!message) return;
      const { action, value } = message;
      const role = isRoleId(message.role) && this.controller.config.roles.some(item => item.role === message.role)
        ? message.role : undefined;
      if (message.role !== undefined && !role) return;
      if (action === 'ready') {
        ready = true;
        previous = '';
        void refresh();
        return;
      }
      void this.controller.enqueue(async () => {
        if (action === 'start' && typeof value === 'string') {
          if (role && this.controller.state.pending) {
            throw new Error('Finish the current workflow before sending a standalone prompt.');
          }
          const context = message.useHistory === true ? selections.get(role)?.conversation : undefined;
          await this.controller.start(value, !role && message.testFirst === true, role, context);
        } else if (action === 'commands' || action === 'skills') {
          await this.controller.chooseInvocation(action === 'commands' ? '/' : '$', role);
        } else if (action === 'history') {
          await history(role);
        } else if (action === 'transcript') {
          await selections.get(role)?.open();
        } else if (action === 'clearHistory') {
          selections.delete(role);
          drafts.delete(role);
          imageRoots.delete(role);
          updateImageRoots();
        } else if (action === 'approve' && !role) {
          await this.controller.approve();
        } else if (action === 'handoff' && !role && this.controller.state.pending?.handoff) {
          await this.controller.openFile(this.controller.state.pending.handoff);
        } else if (action === 'terminal' && role) {
          this.controller.showTerminal(role);
        }
      }).then(() => refresh());
    });
    const changes = this.controller.onDidChange(refresh);
    const visibility = onVisibility(refresh);
    const timer = setInterval(() => void refresh(), 1000);
    view.onDidDispose(() => {
      clearInterval(timer);
      messages.dispose();
      changes.dispose();
      visibility.dispose();
    });
    return {
      history,
      focus(target) {
        focusTarget = target;
        void refresh();
      },
    };
  }
}

function render(viewSource: string): string {
  const nonce = randomUUID();
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${viewSource}; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'">
<style nonce="${nonce}">
  html { overflow-y: auto; }
  body { box-sizing: border-box; margin: 0 auto; max-width: 960px; padding: 12px 14px 28px; }
  h2, h3 { margin: 0; }
  .workflow, .agent { display: grid; gap: 8px; margin-bottom: 12px; padding: 12px; border: 1px solid var(--vscode-panel-border); border-radius: 6px; }
  .workflow h2, #agents-title { font-size: 1.1rem; }
  .agent h3 { font-size: 1rem; }
  form, #agents { display: grid; gap: 8px; }
  textarea, select { box-sizing: border-box; width: 100%; padding: 6px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); }
  textarea { min-height: 76px; resize: vertical; font: inherit; }
  button { padding: 5px 8px; border: 1px solid transparent; color: var(--vscode-button-foreground); background: var(--vscode-button-background); cursor: pointer; }
  button:hover { background: var(--vscode-button-hoverBackground); }
  button.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
  button:disabled { opacity: .55; cursor: default; }
  :focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: 1px; }
  small, .meta { color: var(--vscode-descriptionForeground); }
  .buttons { display: flex; gap: 6px; flex-wrap: wrap; }
  .log { min-height: 3rem; max-height: 14rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; padding: 8px; background: var(--vscode-editor-background); font-family: var(--vscode-editor-font-family), monospace; }
  .conversation { border: 1px solid var(--vscode-panel-border); padding: 8px; border-radius: 6px; min-width: 0; }
  .conversation summary { cursor: pointer; }
  .conversation-tools { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 8px 0; }
  .conversation-scroll { display: grid; gap: 12px; max-height: 30rem; overflow-y: auto; padding: 4px; }
  .message { overflow-wrap: anywhere; white-space: pre-wrap; min-width: 0; line-height: 1.45; }
  .message.user { justify-self: end; max-width: 90%; padding: 6px 10px; border-radius: 6px; background: var(--vscode-editorWidget-background); border: 1px solid var(--vscode-panel-border); }
  .message strong { display: block; margin-bottom: 4px; color: var(--vscode-descriptionForeground); }
  .message img { display: block; max-width: 100%; max-height: 280px; object-fit: contain; margin: 6px 0; }
  [hidden] { display: none !important; }
  #error { color: var(--vscode-errorForeground); }
</style>
</head>
<body>
<section class="workflow" aria-labelledby="workflow-title">
  <h2 id="workflow-title">Workflow</h2>
  <form id="composer">
    <label for="task">Task request</label>
    <textarea id="task" required placeholder="Describe what you want the agents to do" aria-describedby="keys"></textarea>
    <small id="keys">Enter to send · Shift+Enter for a new line</small>
    <label for="workflow">Workflow mode</label>
    <select id="workflow">
      <option value="standard">Standard</option>
      <option value="test-first">Test First</option>
    </select>
    <div class="buttons">
      <button data-action="start" type="submit" disabled>Start Task</button>
      <button data-action="commands" class="secondary" type="button">/ Commands</button>
      <button data-action="skills" class="secondary" type="button">$ Codex Skills</button>
      <button data-action="history" class="secondary" type="button">Task History</button>
      <button data-action="transcript" class="secondary" type="button" hidden>Open History Details</button>
    </div>
    <small class="history-draft" role="status" hidden></small>
  </form>
  <div id="status" role="status"></div>
  <div class="buttons">
    <button id="handoff" class="secondary" disabled>Open Handoff</button>
    <button id="approve" disabled>Approve &amp; Run Next</button>
  </div>
  <div id="error" role="alert"></div>
</section>
<section id="agents" aria-labelledby="agents-title">
  <h2 id="agents-title" tabindex="-1">Agents</h2>
  <div id="agent-list"></div>
</section>
<template id="agent-template">
  <article class="agent">
    <h3></h3>
    <div class="meta" role="status"></div>
    <form>
      <textarea required placeholder="Send a prompt to this agent" aria-label="Agent prompt"></textarea>
      <div class="buttons">
        <button data-action="start" type="submit" disabled>Send to Agent</button>
        <button data-action="commands" class="secondary" type="button">/ Commands</button>
        <button data-action="skills" class="secondary" type="button">$ Codex Skills</button>
        <button data-action="history" class="secondary" type="button">Task History</button>
        <button data-action="transcript" class="secondary" type="button" hidden>Open History Details</button>
      </div>
      <small class="history-draft" role="status" hidden></small>
    </form>
    <pre class="log" tabindex="0" aria-label="CLI log">No CLI output yet.</pre>
    <div class="buttons">
      <button data-action="terminal" class="secondary" type="button" disabled>Open Role Terminal</button>
    </div>
  </article>
</template>
<template id="conversation-template">
  <details class="conversation" hidden>
    <summary></summary>
    <div class="conversation-tools">
      <label><input type="checkbox" class="include-context" checked> Include conversation text with next prompt</label>
      <button class="secondary jump-latest" type="button">Jump to latest</button>
      <button class="secondary clear-history" type="button">Clear history</button>
    </div>
    <div class="conversation-scroll" tabindex="0" aria-label="Conversation messages"></div>
  </details>
</template>
<script nonce="${nonce}">
  const vscode = acquireVsCodeApi();
  const el = id => document.getElementById(id);
  const send = (action, role, value) => vscode.postMessage({ action, role, value });
  const cards = new Map();
  const saved = vscode.getState() || {};
  const drafts = { ...saved.agentDrafts };
  const workflow = el('workflow');
  if (saved.workflow === 'test-first') workflow.value = 'test-first';
  const save = () => vscode.setState({ workflow: workflow.value, draft: el('task').value, agentDrafts: drafts });
  workflow.addEventListener('change', save);

  function attachComposer(form, role) {
    const task = form.querySelector('textarea');
    const start = form.querySelector('[data-action="start"]');
    const historyLabel = form.querySelector('.history-draft');
    const transcript = form.querySelector('[data-action="transcript"]');
    const conversation = el('conversation-template').content.firstElementChild.cloneNode(true);
    const messages = conversation.querySelector('.conversation-scroll');
    const includeContext = conversation.querySelector('.include-context');
    task.value = (role ? drafts[role] : saved.draft) || '';
    const saveDraft = () => {
      if (role) drafts[role] = task.value;
      save();
    };
    task.addEventListener('input', saveDraft);
    task.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.shiftKey || event.isComposing || event.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat && !start.disabled) form.requestSubmit();
      if (start.disabled) {
        const prefix = task.value.trim();
        if (prefix === '/' || prefix === '$') send(prefix === '/' ? 'commands' : 'skills', role);
      }
    });
    form.addEventListener('submit', event => {
      event.preventDefault();
      const value = task.value.trim();
      if (value === '/' || value === '$') {
        send(value === '/' ? 'commands' : 'skills', role);
        return;
      }
      if (start.disabled) return;
      if (!value || /^(?:enter|return)$/i.test(value)) {
        el('error').textContent = 'Describe the change you want before starting the task.';
        task.focus();
        return;
      }
      el('error').textContent = '';
      vscode.postMessage({ action: 'start', role, value, testFirst: !role && workflow.value === 'test-first',
        useHistory: !conversation.hidden && includeContext.checked });
    });
    for (const button of form.querySelectorAll('button[type="button"]')) {
      button.addEventListener('click', () => send(button.dataset.action, role));
    }
    conversation.querySelector('.jump-latest').addEventListener('click', () => {
      messages.scrollTop = messages.scrollHeight;
    });
    conversation.querySelector('.clear-history').addEventListener('click', () => {
      conversation.hidden = true;
      messages.replaceChildren();
      historyLabel.hidden = true;
      transcript.hidden = true;
      send('clearHistory', role);
      task.focus();
    });
    form.append(conversation);
    return {
      task, start,
      load(draft) {
        task.value = draft.prompt;
        saveDraft();
        historyLabel.textContent = 'Loaded prompt · ' + draft.title;
        historyLabel.hidden = false;
        transcript.hidden = false;
        conversation.hidden = !draft.messages?.length;
        messages.replaceChildren();
        if (draft.messages?.length) {
          conversation.querySelector('summary').textContent = draft.title + ' · ' + draft.messages.length + ' messages';
          const turns = document.createDocumentFragment();
          for (const message of draft.messages) {
            const turn = document.createElement('article');
            turn.className = 'message' + (message.user ? ' user' : '');
            const label = document.createElement('strong');
            label.textContent = message.user ? 'You' : 'Antigravity';
            const text = document.createElement('div');
            text.textContent = message.text;
            turn.append(label, text);
            for (const src of message.images) {
              if (src) {
                const image = document.createElement('img');
                image.src = src;
                image.loading = 'lazy';
                image.alt = 'Archived attachment';
                turn.append(image);
              } else {
                const missing = document.createElement('small');
                missing.textContent = 'Attachment unavailable locally';
                turn.append(missing);
              }
            }
            turns.append(turn);
          }
          messages.append(turns);
          messages.scrollTop = 0;
          includeContext.checked = true;
          conversation.open = true;
        }
        task.focus();
      },
    };
  }

  const composer = attachComposer(el('composer'));
  el('approve').addEventListener('click', () => send('approve'));
  el('handoff').addEventListener('click', () => send('handoff'));

  function createCard(role) {
    const article = el('agent-template').content.firstElementChild.cloneNode(true);
    const terminal = article.querySelector('[data-action="terminal"]');
    terminal.addEventListener('click', () => send('terminal', role));
    return {
      article, terminal,
      title: article.querySelector('h3'),
      meta: article.querySelector('.meta'),
      log: article.querySelector('.log'),
      composer: attachComposer(article.querySelector('form'), role),
    };
  }

  function updateCards(data) {
    const ids = new Set(data.roles.map(role => role.role));
    for (const [id, card] of cards) {
      if (!ids.has(id)) {
        card.article.remove();
        cards.delete(id);
      }
    }
    const list = el('agent-list');
    let next = list.firstElementChild;
    for (const role of data.roles) {
      let card = cards.get(role.role);
      if (!card) {
        card = createCard(role.role);
        cards.set(role.role, card);
      }
      if (card.article !== next) list.insertBefore(card.article, next);
      next = card.article.nextElementSibling;
      card.title.textContent = role.title;
      card.composer.task.setAttribute('aria-label', 'Prompt for ' + role.title);
      card.meta.textContent = [role.engine === 'none' ? 'Unassigned' : role.engine,
        role.status.replaceAll('_', ' '), role.skill].filter(Boolean).join(' · ');
      card.composer.start.disabled = data.running || Boolean(data.pending) || role.engine === 'none';
      card.terminal.disabled = role.status === 'idle' || role.status === 'waiting_approval';
      const output = role.log || 'No CLI output yet.';
      if (card.log.textContent !== output) {
        const follow = card.log.scrollHeight - card.log.clientHeight - card.log.scrollTop < 24;
        card.log.textContent = output;
        if (follow) card.log.scrollTop = card.log.scrollHeight;
      }
    }
  }

  window.addEventListener('message', ({ data }) => {
    if (data.draft) {
      const target = data.role ? cards.get(data.role)?.composer : composer;
      target?.load(data.draft);
      return;
    }
    if (data.focus) {
      const target = data.focus === 'workflow' ? composer.task
        : data.focus === 'agents' ? el('agents-title') : cards.get(data.focus)?.composer.task;
      if (target) {
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'nearest' });
      }
      return;
    }
    if (data.error) el('error').textContent = data.error;
    if (!data.roles) return;
    updateCards(data);
    const active = data.roles.find(role => role.status === 'running');
    const waiting = data.roles.find(role => role.role === data.pending);
    const detail = active ? active.title + ' is running'
      : waiting ? waiting.title + ' is waiting for approval'
      : data.roles.length ? '' : 'Add a position in Roles Assignment.';
    const flow = data.testFirst;
    el('status').textContent = flow?.blocked ? 'Test First blocked · ' + flow.blocked
      : flow?.done ? 'Test First complete · QA and browser passed'
      : flow ? 'Test First · round ' + flow.round + ' · ' + flow.stage.replaceAll('-', ' ') + (detail ? ' · ' + detail : '')
      : detail;
    composer.start.disabled = data.running || data.roles.length === 0;
    el('approve').disabled = !data.pending || data.running;
    el('handoff').disabled = !data.handoff;
  });
  send('ready');
</script>
</body>
</html>`;
}
