import { randomUUID } from 'node:crypto';
import { open, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { homedir } from 'node:os';
import { stripVTControlCharacters } from 'node:util';
import * as vscode from 'vscode';
import { CliRunnerService, logFileFor } from '../services/CliRunnerService';
import { AntigravityChat, AntigravityMessage, listAntigravityChats, readAntigravityChat } from '../services/AntigravityHistoryService';
import { openAntigravityChat } from '../providers/AntigravityChatView';
import {
  hashTests, parseReport, reportFor, runTestCommand, Stage, stageInstructions, stageRoles, TestFirstRun,
  verifyBrowserEvidence, verifyTests,
} from '../types/testFirst';
import { PromptBuilderService } from '../services/PromptBuilderService';
import { historyContextFile, StorageService } from '../services/StorageService';
import {
  defaultConfig, engineLabels, engines, isCustomRole, outputFileFor, PipelineState, requestFile, RoleConfig, RoleId,
} from '../types/agent';

export interface HistoryDraft {
  prompt: string;
  title: string;
  open: () => Promise<void>;
  conversation?: { chat: AntigravityChat; messages: AntigravityMessage[] };
}

export class OrchestratorController implements vscode.Disposable {
  config = defaultConfig();
  readonly state: PipelineState = {};
  testFirst?: TestFirstRun;
  private singleRole?: RoleId;
  private hasHistoryContext = false;
  private readonly archivedLogs = new Map<RoleId, Promise<vscode.Uri | undefined>>();
  private readonly skills = new Map<RoleId, string>();
  private storage?: StorageService;
  private runner?: CliRunnerService;
  private watcher?: vscode.Disposable;
  private queue = Promise.resolve();
  private statusPoll?: ReturnType<typeof setInterval>;
  private readonly prompts = new PromptBuilderService();
  private readonly changes = new vscode.EventEmitter<void>();
  private readonly closeListener = vscode.window.onDidCloseTerminal(terminal => {
    const runner = this.runner;
    const role = runner?.forget(terminal);
    const active = this.state.active;
    if (role && active?.role === role) {
      void this.enqueue(async () => {
        await this.checkStatus();
        if (this.state.active === active) {
          this.fail(role, 'Terminal closed before the step completed.');
        }
      });
    }
  });

  readonly onDidChange = this.changes.event;

  get folder(): vscode.WorkspaceFolder | undefined {
    return this.storage?.folder;
  }

  get handoffFiles(): string[] {
    return [requestFile, ...this.config.roles.map(role => role.outputFile)];
  }

  showTerminal(role: RoleId): void {
    this.runner?.showRole(role);
  }

  async chooseInvocation(prefix: '/' | '$', target?: RoleId): Promise<void> {
    const storage = await this.requireStorage();
    if (!storage) {
      return;
    }
    const roles = this.config.roles.filter(role => prefix === '$' ? role.engine === 'codex' : role.engine !== 'none');
    const selected = target ? { role: roles.find(role => role.role === target) } : await vscode.window.showQuickPick(roles.map(role => ({
      label: role.title, description: engineLabels[role.engine], role,
    })), { title: prefix === '$' ? 'Codex Skill' : 'Agent Commands and Skills' });
    const role = selected?.role;
    if (!role || role.engine === 'none') {
      return;
    }
    const commands = role.engine === 'agy'
      ? ['/browser', '/plan', '/goal', '/compact', '/grill-me', '/teamwork', '/learn', '/schedule']
      : ['/plan', '/compact', '/model', '/permissions', '/skills', '/resume'];
    const home = vscode.Uri.file(homedir());
    const roots = [
      vscode.Uri.joinPath(storage.folder.uri, '.agents', 'skills'),
      ...(role.engine === 'codex'
        ? [vscode.Uri.joinPath(home, '.agents', 'skills'), vscode.Uri.joinPath(home, '.codex', 'skills')]
        : [vscode.Uri.joinPath(home, '.gemini', 'config', 'skills')]),
    ];
    const skills = new Set<string>();
    for (const root of roots) {
      try {
        for (const [name, type] of await vscode.workspace.fs.readDirectory(root)) {
          if (type !== vscode.FileType.Directory || !/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(name)) {
            continue;
          }
          try {
            await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, name, 'SKILL.md'));
            skills.add((role.engine === 'agy' ? '/' : '$') + name);
          } catch (error) {
            if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
          }
        }
      } catch (error) {
        if (!(error instanceof vscode.FileSystemError && error.code === 'FileNotFound')) throw error;
      }
    }
    const choices = [
      ...(prefix === '/' ? commands.map(label => ({ label, description: 'Copy and open interactive CLI', action: 'command' })) : []),
      ...[...skills].filter(label => !commands.includes(label)).sort()
        .map(label => ({ label, description: 'Assign skill to this role for upcoming steps', action: 'skill' })),
      ...(this.skills.has(role.role) ? [{ label: 'Clear selected skill', description: this.skills.get(role.role), action: 'clear' }] : []),
    ];
    if (!choices.length) {
      void vscode.window.showInformationMessage('No installed skills were found for this role.');
      return;
    }
    const choice = await vscode.window.showQuickPick(choices, { title: role.title, matchOnDescription: true });
    if (choice?.action === 'command') {
      await this.runner?.openInteractive(role.engine, choice.label);
    } else if (choice?.action === 'skill') {
      this.skills.set(role.role, choice.label);
      this.changes.fire();
    } else if (choice?.action === 'clear') {
      this.skills.delete(role.role);
      this.changes.fire();
    }
  }

  selectedSkill(role: RoleId): string | undefined {
    return this.skills.get(role);
  }

  async readLog(role: RoleId, includeArchived = false): Promise<string> {
    if (!this.storage || !this.config.roles.some(item => item.role === role)) {
      return '';
    }
    let file;
    let archived = false;
    try {
      file = await open(this.storage.uri(logFileFor(role)).fsPath, 'r');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      if (!includeArchived) return '';
      let lookup = this.archivedLogs.get(role);
      if (!lookup) {
        lookup = this.storage.findArchivedArtifact(logFileFor(role));
        this.archivedLogs.set(role, lookup);
      }
      const uri = await lookup;
      if (!uri) return '';
      try {
        file = await open(uri.fsPath, 'r');
        archived = true;
      } catch (archiveError) {
        if ((archiveError as NodeJS.ErrnoException).code === 'ENOENT') {
          this.archivedLogs.delete(role);
          return '';
        }
        throw archiveError;
      }
    }
    try {
      const { size } = await file.stat();
      const length = Math.min(size, 64 * 1024);
      const bytes = Buffer.alloc(length);
      const { bytesRead } = await file.read(bytes, 0, length, size - length);
      const text = stripVTControlCharacters(bytes.subarray(0, bytesRead).toString('utf8'));
      return (archived ? '[Previous task]\n' : '') + (size > length ? '…\n' + text.slice(text.indexOf('\n') + 1) : text);
    } finally {
      await file.close();
    }
  }

  // Serialize commands and completion events against the same pipeline.
  enqueue(action: () => Promise<void>): Promise<void> {
    this.queue = this.queue.then(action).catch((error: unknown) => {
      void vscode.window.showErrorMessage(`GlassBox Agents: ${error instanceof Error ? error.message : String(error)}`);
    });
    return this.queue;
  }

  async selectWorkspace(): Promise<void> {
    if (this.state.active || this.state.pending) {
      throw new Error('Finish the current pipeline before switching workspace folders.');
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    const folder = folders.length === 1 ? folders[0] : await vscode.window.showWorkspaceFolderPick({
      placeHolder: 'Select the project to run GlassBox Agents in',
    });
    if (folder) {
      await this.useWorkspace(folder);
    }
  }

  async useWorkspace(folder: vscode.WorkspaceFolder): Promise<void> {
    if (this.folder?.uri.toString() === folder.uri.toString()) {
      return;
    }
    if (folder.uri.scheme !== 'file') {
      throw new Error('GlassBox Agents requires a workspace folder backed by the terminal filesystem.');
    }
    const storage = new StorageService(folder);
    const config = await storage.initialize();
    this.watcher?.dispose();
    this.runner?.dispose();
    this.storage = storage;
    this.runner = new CliRunnerService(storage);
    this.config = config;
    this.testFirst = undefined;
    this.singleRole = undefined;
    this.hasHistoryContext = false;
    this.archivedLogs.clear();
    this.skills.clear();
    this.watcher = storage.watchStatus(() => {
      void this.enqueue(() => this.checkStatus());
    });
    this.changes.fire();
  }

  private async requireStorage(): Promise<StorageService | undefined> {
    if (!this.storage) {
      if (!vscode.workspace.workspaceFolders?.length) {
        throw new Error('Open a workspace folder first.');
      }
      await this.selectWorkspace();
    }
    return this.storage;
  }

  async assign(role: RoleId): Promise<void> {
    const storage = await this.requireStorage();
    if (!storage) {
      return;
    }
    const current = this.config.roles.find(item => item.role === role);
    if (!current) {
      return;
    }
    const selected = await vscode.window.showQuickPick(
      engines.map(engine => ({ engine, label: engineLabels[engine] })),
      { placeHolder: `Assign an agent to ${current.title}` },
    );
    if (selected && selected.engine !== current.engine) {
      await this.saveRoles(storage, this.config.roles.map(item =>
        item === current ? { ...item, engine: selected.engine } : item));
      this.skills.delete(role);
      this.changes.fire();
    }
  }

  private async saveRoles(storage: StorageService, roles: RoleConfig[]): Promise<void> {
    const updated = { ...this.config, roles };
    await storage.saveConfig(updated);
    this.config = updated;
    this.changes.fire();
  }

  private async requireEditableRoles(): Promise<StorageService | undefined> {
    if (this.state.active || this.state.pending) {
      throw new Error('Finish the current workflow before changing its positions.');
    }
    return this.requireStorage();
  }

  async configureRole(role?: RoleId): Promise<void> {
    const storage = await this.requireEditableRoles();
    if (!storage) {
      return;
    }
    const index = this.config.roles.findIndex(item => item.role === role);
    const existing = this.config.roles[index];
    if (role && !existing) {
      return;
    }
    const custom = !existing || isCustomRole(existing.role);
    const title = await vscode.window.showInputBox({
      title: existing ? 'Edit Position' : 'Add Position',
      prompt: 'Position name',
      value: existing?.title,
      validateInput: value => value.trim() ? undefined : 'Enter a position name.',
    });
    if (!title?.trim()) {
      return;
    }
    const instructions = await vscode.window.showInputBox({
      title: title.trim(),
      prompt: custom ? 'Describe the responsibilities and handoff for this position' : 'Additional role instructions (optional)',
      value: existing?.instructions,
      validateInput: value => custom && !value.trim() ? 'Enter the position responsibilities.' : undefined,
    });
    if (instructions === undefined) {
      return;
    }
    let engine = existing?.engine ?? 'none';
    if (!existing) {
      const selected = await vscode.window.showQuickPick(
        engines.map(value => ({ label: engineLabels[value], engine: value })),
        { title: 'Assign Agent' },
      );
      if (!selected) {
        return;
      }
      engine = selected.engine;
    }
    let workspaceWrite: boolean | undefined;
    if (custom) {
      const access = await vscode.window.showQuickPick([
        { label: 'Read-only', description: 'Codex can inspect the project and return a handoff', write: false },
        { label: 'Workspace write', description: 'Codex can modify files in this workspace', write: true },
      ], { title: 'Codex Sandbox', placeHolder: existing?.workspaceWrite ? 'Current: Workspace write' : 'Default: Read-only' });
      if (!access) {
        return;
      }
      workspaceWrite = access.write;
    }
    const count = this.config.roles.length + (existing ? 0 : 1);
    const order = count === 1 ? '1' : await vscode.window.showInputBox({
      title: 'Workflow Order',
      prompt: `Enter the position in the workflow (1–${count})`,
      value: String(existing ? index + 1 : count),
      validateInput: value => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= count
        ? undefined : `Enter a whole number between 1 and ${count}.`,
    });
    if (order === undefined) {
      return;
    }

    const id: RoleId = existing?.role ?? `step-${randomUUID()}`;
    const updated = this.config.roles.filter(item => item !== existing);
    updated.splice(Number(order) - 1, 0, {
      role: id, title: title.trim(), engine, instructions: instructions.trim(), workspaceWrite,
      outputFile: outputFileFor(id), status: existing?.status ?? 'idle',
    });
    await this.saveRoles(storage, updated);
    if (existing && existing.title !== title.trim()) {
      this.runner?.closeRole(id);
    }
  }

  async removeRole(role: RoleId): Promise<void> {
    const storage = await this.requireEditableRoles();
    const current = this.config.roles.find(item => item.role === role);
    if (!storage || !current) {
      return;
    }
    const remove = 'Remove Position';
    const choice = await vscode.window.showWarningMessage(
      `Remove "${current.title}" from this workflow?`, { modal: true }, remove,
    );
    if (choice === remove) {
      await this.saveRoles(storage, this.config.roles.filter(item => item !== current));
      this.runner?.closeRole(role);
    }
  }

  async toggleMode(): Promise<void> {
    const storage = await this.requireStorage();
    if (storage) {
      const updated = { ...this.config, autoApprove: !this.config.autoApprove };
      await storage.saveConfig(updated);
      this.config = updated;
      this.changes.fire();
    }
  }

  async openFile(name: string): Promise<void> {
    const storage = await this.requireStorage();
    if (storage && await storage.read(name) !== undefined) {
      await storage.open(name);
    } else if (storage) {
      void vscode.window.showInformationMessage(`${name} has not been generated yet.`);
    }
  }

  async openHistory(draft?: (selection: HistoryDraft) => Promise<void>): Promise<void> {
    const storage = this.storage;
    const [history, antigravity] = await Promise.all([
      storage?.listHistory() ?? [],
      listAntigravityChats().catch((error: unknown) => ({
        chats: [], warnings: [error instanceof Error ? error.message : String(error)],
      })),
    ]);
    const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });
    const choices = [
      ...history.map(entry => ({
        label: entry.title,
        description: `GlassBox${entry.current ? ' · Latest' : ''} · ${date.format(entry.date)}`,
        entry, date: entry.date,
      })),
      ...antigravity.chats.map(chat => ({
        label: chat.title,
        description: chat.source + (chat.date ? ' · ' + date.format(chat.date) : ''),
        chat, date: chat.date,
      })),
    ].sort((a, b) => b.date - a.date);
    if (antigravity.warnings.length) {
      void vscode.window.showWarningMessage('GlassBox Agents: ' + antigravity.warnings.join(' '));
    }
    if (!choices.length) {
      void vscode.window.showInformationMessage('GlassBox Agents: No local tasks or Antigravity chats found.');
      return;
    }
    const selected = await vscode.window.showQuickPick(choices, {
      title: 'Task History', placeHolder: 'Search GlassBox tasks and local Antigravity chats', matchOnDescription: true,
    });
    if (!selected) return;
    if ('chat' in selected) {
      const { chat } = selected;
      if (draft && chat.file) {
        const messages = await readAntigravityChat(chat);
        const prompt = [...messages].reverse().find(message => message.user && message.text)?.text ?? '';
        await draft({ prompt, title: chat.title, open: () => openAntigravityChat(chat), conversation: { chat, messages } });
        return;
      }
      await openAntigravityChat(chat);
      return;
    }
    if (!storage) return;
    const { uri, title } = selected.entry;
    const openFiles = () => this.openHistoryArtifacts(storage, uri, title);
    if (draft) {
      const prompt = await storage.readArtifact(uri, requestFile);
      if (prompt?.trim()) {
        await draft({ prompt: prompt.trimEnd(), title, open: openFiles });
        return;
      }
    }
    await openFiles();
  }

  private async openHistoryArtifacts(storage: StorageService, uri: vscode.Uri, title: string): Promise<void> {
    const artifacts = await storage.listTaskArtifacts(uri);
    const file = artifacts.length === 1 ? artifacts[0] : (await vscode.window.showQuickPick(
      artifacts.map(name => ({
        label: name === requestFile ? 'Original request' : name.startsWith('.log-') ? `CLI log · ${name.slice(5, -4)}` : name,
        name,
      })), { title, placeHolder: 'Select a request, handoff, or log to open' },
    ))?.name;
    if (file) {
      await storage.openArtifact(uri, file);
    }
  }

  async start(request: string, testFirst = false, target?: RoleId, history?: HistoryDraft['conversation']): Promise<void> {
    if (this.state.active) {
      throw new Error('A step is running. Finish it or interrupt it in the terminal before starting another task.');
    }
    const storage = await this.requireStorage();
    if (!storage) {
      return;
    }
    const first = target || testFirst
      ? this.config.roles.find(role => role.role === (target ?? 'ba'))
      : this.config.roles[0];
    if (!first) {
      throw new Error(target ? 'This position is unavailable in the selected workspace.'
        : 'Add a position to the workflow before starting a task.');
    }
    const task = request.trim();
    if (!task || /^(?:enter|return)$/i.test(task)) {
      throw new Error('Describe the change you want before starting the task.');
    }
    let command: string | undefined;
    if (testFirst && !target) {
      if (first.engine !== 'agy' || !['developer', 'tester'].every(id =>
        this.config.roles.some(role => role.role === id && role.engine !== 'none'))) {
        throw new Error('Test First requires BA assigned to Antigravity and an assigned Developer and Tester.');
      }
      command = (await vscode.window.showInputBox({
        title: 'Test First · Acceptance test command',
        prompt: 'GlassBox will run this command in your project before and after implementation',
        placeHolder: 'pnpm test',
        validateInput: value => value.trim() ? undefined : 'Enter the command that runs the acceptance suite.',
      }))?.trim();
      if (!command) {
        return;
      }
    }

    const artifacts = await storage.listTaskArtifacts(storage.uri(''));
    for (const file of new Set([...this.handoffFiles, ...artifacts])) {
      const dirty = vscode.workspace.textDocuments.some(document =>
        document.isDirty && document.uri.toString() === storage.uri(file).toString());
      if (dirty) {
        throw new Error(`Save or revert your edits to ${file} before starting a new task.`);
      }
    }
    await storage.archiveCurrentTask();
    this.archivedLogs.clear();
    for (const file of artifacts) {
      if (file !== requestFile) {
        await storage.remove(file);
      }
    }
    await storage.write(requestFile, task + '\n');
    if (history) {
      const turns = history.messages.map(({ user, text, uploads }) =>
        `## ${user ? 'User' : 'Antigravity'}\n\n${text}`
        + (uploads.length ? `\n\n[${uploads.length} archived attachment(s)]` : ''));
      await storage.write(historyContextFile, [
        '# Previous conversation', history.chat.title, ...turns,
      ].join('\n\n'));
    }
    this.hasHistoryContext = Boolean(history);
    this.singleRole = target;
    this.testFirst = command ? {
      stage: 'analysis', round: 1, command, files: new Map(), initialTests: new Map(), reports: [],
    } : undefined;
    for (const role of this.config.roles) {
      role.status = 'idle';
    }
    this.state.pending = { role: first.role, handoff: requestFile };
    first.status = 'waiting_approval';
    this.changes.fire();
    await this.approve();
  }

  async approve(): Promise<void> {
    const pending = this.state.pending;
    const storage = this.storage;
    const runner = this.runner;
    if (!pending || this.state.active || !storage || !runner) {
      return;
    }
    const index = this.config.roles.findIndex(item => item.role === pending.role);
    const assigned = this.config.roles[index];
    if (!assigned) {
      return;
    }
    const flow = this.testFirst;
    const config = flow ? { ...assigned, outputFile: reportFor(flow) } : assigned;
    if (flow && config.role === 'ba' && config.engine !== 'agy') {
      throw new Error('Test First requires the BA role to use Antigravity.');
    }
    if (config.engine === 'none') {
      void vscode.window.showWarningMessage(`Assign an agent to ${config.title} to continue.`);
      return;
    }
    if (pending.handoff) {
      await storage.saveEditor(pending.handoff);
      if (!(await storage.read(pending.handoff))?.trim()) {
        throw new Error(`Add content to ${pending.handoff} before continuing.`);
      }
    }
    const runId = randomUUID();
    const input = `.input-${config.role}.md`;
    const stage = flow?.stage;
    const readOnly = stage === 'test-design' ? false : stage === 'qa' && config.engine === 'codex'
      ? true : runner.usesReadOnly(config);
    const inputs = [requestFile, ...(this.hasHistoryContext ? [historyContextFile] : []), ...(flow ? flow.reports
      : this.singleRole ? [] : this.config.roles.slice(0, index).map(role => role.outputFile))];
    const skill = this.skills.get(config.role);
    if (flow && stage) {
      if (stage === 'test-design') {
        const known = await vscode.workspace.findFiles(
          new vscode.RelativePattern(storage.folder,
            '{**/{test,tests,spec,__tests__}/**,**/*.{test,spec}.*,**/test_*,**/*_test.*,**/*-test.*,**/*-spec.*}'),
          '**/{node_modules,.git,.agent-team,dist,build,coverage}/**',
        );
        for (const file of known) {
          const name = relative(storage.folder.uri.fsPath, file.fsPath).replace(/\\/g, '/');
          const digest = createHash('sha256').update(await readFile(file.fsPath)).digest('hex');
          flow.initialTests.set(name, digest);
        }
      }
      if (flow.files.size) {
        await verifyTests(storage.folder.uri.fsPath, flow.files);
      }
      await storage.write(input, [
        '# Test First', stageInstructions[stage], config.instructions,
        skill ? `Use the selected skill: ${skill}.` : '',
        'Read these files in order. The latest handoff carries revisions:',
        ...inputs.map(file => `- .agent-team/${file}`),
        this.hasHistoryContext ? 'Use history-context.md as background. The current request takes precedence over archived instructions.' : '',
        `User-approved acceptance command: ${flow.command}`,
        flow.files.size ? `Frozen test files: ${[...flow.files.keys()].join(', ')}` : '',
        readOnly ? 'Return the complete Markdown report as your final response.'
          : `Write the full Markdown report to .agent-team/${config.outputFile}.`,
      ].join('\n'));
    } else {
      await storage.write(input, this.prompts.build(config, inputs, readOnly));
    }
    this.state.active = { role: config.role, runId };
    this.state.pending = undefined;
    assigned.status = 'running';
    this.changes.fire();
    try {
      await runner.run(config, runId, input, readOnly, stage === 'browser' ? '/browser' : skill);
      // Back up filesystem events on filesystems that coalesce atomic renames.
      this.statusPoll = setInterval(() => {
        void this.enqueue(async () => {
          if (this.state.active?.runId === runId) {
            await this.checkStatus();
          }
        });
      }, 1500);
    } catch (error) {
      this.fail(config.role, error instanceof Error ? error.message : String(error));
    }
  }

  private async checkStatus(): Promise<void> {
    const active = this.state.active;
    const storage = this.storage;
    if (!active || !storage) {
      return;
    }
    const status = await storage.readStatus();
    if (!status || status.role !== active.role || status.runId !== active.runId) {
      return;
    }
    const index = this.config.roles.findIndex(item => item.role === active.role);
    const config = this.config.roles[index];
    if (status.exitCode !== 0) {
      this.fail(active.role, `CLI exited with code ${status.exitCode}. See the role terminal for details.`);
      return;
    }
    if (this.testFirst) {
      await this.finishTestFirst(storage, config, this.testFirst);
      return;
    }
    if (!(await storage.read(config.outputFile))?.trim()) {
      this.fail(active.role, `The CLI produced no handoff in ${config.outputFile}.`);
      return;
    }
    this.state.active = undefined;
    clearInterval(this.statusPoll);
    config.status = 'completed';
    const next = this.singleRole ? undefined : this.config.roles[index + 1];
    if (next) {
      next.status = 'waiting_approval';
      this.state.pending = { role: next.role, handoff: config.outputFile };
    }
    this.changes.fire();
    await storage.open(config.outputFile);
    if (!next) {
      void vscode.window.showInformationMessage(this.singleRole
        ? `${config.title} completed the task.` : 'GlassBox Agents completed the pipeline.');
      return;
    }
    if (this.config.autoApprove) {
      await this.approve();
      return;
    }

    const pending = this.state.pending;
    const agent = next.engine === 'none' ? next.title : engineLabels[next.engine];
    const approve = `Approve & Send to ${agent}`;
    const edit = 'Edit Prompt';
    void vscode.window.showInformationMessage(
      `Review ${config.outputFile} before continuing to ${next.title}.`, approve, edit,
    ).then(choice => {
      void this.enqueue(async () => {
        if (this.state.pending !== pending) {
          return;
        }
        if (choice === approve) {
          await this.approve();
        } else if (choice === edit) {
          await storage.open(config.outputFile);
        }
      });
    });
  }

  private async finishTestFirst(storage: StorageService, role: RoleConfig, flow: TestFirstRun): Promise<void> {
    const report = reportFor(flow);
    const markdown = await storage.read(report);
    try {
      if (!markdown?.trim()) {
        throw new Error(`Missing report: ${report}`);
      }
      const stage = flow.stage;
      const cwd = storage.folder.uri.fsPath;
      if (flow.files.size) {
        await verifyTests(cwd, flow.files);
      }
      const linear: Partial<Record<Stage, Stage>> = {
        analysis: 'test-design', 'test-design': 'build-brief', 'build-brief': 'implementation',
        implementation: 'qa-brief', 'qa-brief': 'qa', qa: 'browser', 'fix-brief': 'implementation',
      };
      let next = linear[stage];
      let nextRound = flow.round;
      if (stage === 'test-design' || stage === 'qa' || stage === 'browser') {
        const result = parseReport(markdown);
        if (result.verdict === 'blocked') {
          throw new Error(result.evidence);
        }
        if (stage === 'test-design' && result.verdict !== 'red'
          || stage !== 'test-design' && !['pass', 'fail'].includes(result.verdict)) {
          throw new Error('Invalid verdict for this step.');
        }
        let failed = result.verdict === 'fail';
        if (stage === 'browser') {
          verifyBrowserEvidence(result.url, result.actions);
        } else {
          const hashes = stage === 'test-design' ? await hashTests(cwd, result.files) : flow.files;
          if (stage === 'test-design' && [...hashes].every(([file, digest]) =>
            flow.initialTests.get(file.replace(/\\/g, '/').replace(/^\.\//, '')) === digest)) {
            throw new Error('No new or updated acceptance test was reported.');
          }
          const observed = await runTestCommand(flow.command, cwd);
          const evidence = `tf-${flow.round}-${stage}-command.txt`;
          await storage.write(evidence, `Exit code: ${observed.code ?? 'unavailable'}\n${observed.output}\n`);
          flow.reports.push(evidence);
          await verifyTests(cwd, hashes);
          if (observed.code === null || [126, 127, 9009].includes(observed.code)) {
            throw new Error(`The acceptance command could not run. See ${evidence}.`);
          }
          if (stage === 'test-design') {
            if (observed.code === 0) {
              throw new Error('The acceptance tests already pass. Review the tests before implementation.');
            }
            flow.files = hashes;
          } else {
            failed ||= observed.code !== 0;
          }
        }
        if (failed) {
          if (flow.round >= 3) {
            throw new Error('The acceptance checks still fail after two correction rounds.');
          }
          next = 'fix-brief';
          nextRound++;
        }
      }
      flow.reports.push(report);
      this.state.active = undefined;
      clearInterval(this.statusPoll);
      role.status = 'completed';
      if (next) {
        flow.stage = next;
        flow.round = nextRound;
        const assigned = this.config.roles.find(item => item.role === stageRoles[next]);
        if (!assigned) {
          throw new Error('The next Test First role is unavailable.');
        }
        assigned.status = 'waiting_approval';
        this.state.pending = { role: assigned.role, handoff: report };
      } else {
        flow.done = true;
        void vscode.window.showInformationMessage('Test First complete: QA and browser acceptance passed.');
      }
      this.changes.fire();
      await storage.open(report);
      if (next && this.config.autoApprove) {
        try {
          await this.approve();
        } catch (error) {
          const failedRole = this.state.pending?.role ?? stageRoles[next];
          this.state.pending = undefined;
          this.fail(failedRole, error instanceof Error ? error.message : String(error));
        }
      }
    } catch (error) {
      this.state.pending = undefined;
      this.fail(role.role, error instanceof Error ? error.message : String(error));
      if (markdown?.trim()) {
        await storage.open(report);
      }
    }
  }

  private fail(role: RoleId, message: string): void {
    if (this.testFirst) {
      this.testFirst.blocked = message;
    }
    this.state.active = undefined;
    clearInterval(this.statusPoll);
    const config = this.config.roles.find(item => item.role === role);
    if (config) {
      config.status = 'failed';
    }
    this.changes.fire();
    void vscode.window.showErrorMessage(`${config?.title ?? role}: ${message}`);
  }

  dispose(): void {
    clearInterval(this.statusPoll);
    this.watcher?.dispose();
    this.closeListener.dispose();
    this.runner?.dispose();
    this.changes.dispose();
  }
}
