import * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { builtInRoles, defaultConfig, engines, isRoleId, outputFileFor, PipelineConfig, requestFile, RoleConfig, StepState } from '../types/agent';

const statusFile = '.step-status.json';
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const historyDirectory = 'history';
export const historyContextFile = 'history-context.md';
const historyId = /^\d{13}-[a-f0-9-]{36}$/;
const builtInFiles = builtInRoles.map(outputFileFor);

function isTaskArtifact(name: string): boolean {
  if (name === historyContextFile) return true;
  if (/^tf-\d+-(?:analysis|test-design|build-brief|implementation|qa-brief|qa|browser|fix-brief)(?:\.md|-command\.txt)$/.test(name)) {
    return true;
  }
  if (name === requestFile || builtInFiles.includes(name)) {
    return true;
  }
  if (name.startsWith('.log-') && name.endsWith('.txt')) {
    return isRoleId(name.slice(5, -4));
  }
  return name.endsWith('-handoff.md') && isRoleId(name.slice(0, -11)) && name.startsWith('step-');
}

export interface TaskHistoryEntry {
  uri: vscode.Uri;
  title: string;
  date: number;
  current: boolean;
}

function isMissing(error: unknown): boolean {
  return error instanceof vscode.FileSystemError && error.code === 'FileNotFound';
}

export class StorageService {
  constructor(readonly folder: vscode.WorkspaceFolder) {}

  uri(name: string): vscode.Uri {
    return vscode.Uri.joinPath(this.folder.uri, '.agent-team', name);
  }

  async initialize(): Promise<PipelineConfig> {
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.folder.uri, '.agent-team'));
    const ignore = vscode.Uri.joinPath(this.folder.uri, '.gitignore');
    const contents = await this.readUri(ignore) ?? '';
    if (!contents.split(/\r?\n/).some(line => line === '.agent-team/' || line === '/.agent-team/')) {
      const newline = contents.includes('\r\n') ? '\r\n' : '\n';
      const separator = contents && !contents.endsWith('\n') ? newline : '';
      await vscode.workspace.fs.writeFile(ignore, encoder.encode(contents + separator + '.agent-team/' + newline));
    }

    const config = defaultConfig();
    const saved = await this.read('config.json');
    if (saved === undefined) {
      await this.saveConfig(config);
      return config;
    }
    type SavedRole = Partial<Pick<RoleConfig, 'role' | 'title' | 'engine' | 'instructions' | 'workspaceWrite'>>;
    const parsed = JSON.parse(saved) as {
      autoApprove?: boolean;
      roles?: SavedRole[] | Record<string, SavedRole>;
    } | null;
    config.autoApprove = parsed?.autoApprove === true;
    const savedRoles = parsed?.roles;
    if (Array.isArray(savedRoles)) {
      const restored: RoleConfig[] = [];
      for (const row of savedRoles) {
        if (!isRoleId(row?.role) || restored.some(role => role.role === row.role)) {
          continue;
        }
        const original = config.roles.find(role => role.role === row.role);
        restored.push({
          role: row.role,
          title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : original?.title ?? row.role,
          instructions: typeof row.instructions === 'string' ? row.instructions : '',
          engine: row.engine && engines.includes(row.engine) ? row.engine : original?.engine ?? 'none',
          status: 'idle',
          outputFile: outputFileFor(row.role),
          workspaceWrite: row.workspaceWrite === true,
        });
      }
      config.roles = restored;
    } else {
      // Earlier versions stored only the engine assignments keyed by built-in role.
      for (const role of config.roles) {
        const engine = savedRoles?.[role.role]?.engine;
        if (engine && engines.includes(engine)) {
          role.engine = engine;
        }
      }
    }
    return config;
  }

  async saveConfig(config: PipelineConfig): Promise<void> {
    const roles = config.roles.map(({ role, title, engine, instructions, workspaceWrite }) =>
      ({ role, title, engine, instructions, workspaceWrite }));
    await this.write('config.json', JSON.stringify({ autoApprove: config.autoApprove, roles }, null, 2) + '\n');
  }

  async listTaskArtifacts(directory: vscode.Uri): Promise<string[]> {
    const entries = await vscode.workspace.fs.readDirectory(directory);
    return entries.filter(([name, type]) => type === vscode.FileType.File && isTaskArtifact(name))
      .map(([name]) => name)
      .sort((a, b) => {
        const order = (name: string) => name === requestFile ? 0 : name.startsWith('.log-') ? 2 : 1;
        return order(a) - order(b) || a.localeCompare(b);
      });
  }

  async archiveCurrentTask(): Promise<void> {
    const source = this.uri('');
    const artifacts = await this.listTaskArtifacts(source);
    if (!artifacts.includes(requestFile)) {
      return;
    }
    const root = this.uri(historyDirectory);
    const id = `${Date.now()}-${randomUUID()}`;
    const staging = vscode.Uri.joinPath(root, `pending-${id}`);
    await vscode.workspace.fs.createDirectory(staging);
    try {
      for (const file of artifacts) {
        await vscode.workspace.fs.copy(vscode.Uri.joinPath(source, file), vscode.Uri.joinPath(staging, file));
      }
      await vscode.workspace.fs.rename(staging, vscode.Uri.joinPath(root, id));
    } catch (error) {
      try {
        await vscode.workspace.fs.delete(staging, { recursive: true });
      } catch {
        // An incomplete directory is ignored by the history reader.
      }
      throw error;
    }
  }

  async listHistory(): Promise<TaskHistoryEntry[]> {
    const root = this.uri(historyDirectory);
    let directories: [string, vscode.FileType][] = [];
    try {
      directories = await vscode.workspace.fs.readDirectory(root);
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
    const archived = directories
      .filter(([name, type]) => type === vscode.FileType.Directory && historyId.test(name))
      .sort(([a], [b]) => b.localeCompare(a));
    const entries: TaskHistoryEntry[] = [];
    for (const [uri, current] of [
      [this.uri(''), true] as const,
      ...archived.map(([name]) => [vscode.Uri.joinPath(root, name), false] as const),
    ]) {
      const request = vscode.Uri.joinPath(uri, requestFile);
      const contents = await this.readUri(request);
      if (contents !== undefined) {
        const title = contents.trim().split(/\r?\n/, 1)[0] || 'Untitled task';
        entries.push({
          uri, current, title: title.length > 100 ? title.slice(0, 97) + '…' : title,
          date: (await vscode.workspace.fs.stat(request)).mtime,
        });
      }
    }
    return entries;
  }

  async findArchivedArtifact(name: string): Promise<vscode.Uri | undefined> {
    const root = this.uri(historyDirectory);
    let folders: [string, vscode.FileType][];
    try {
      folders = await vscode.workspace.fs.readDirectory(root);
    } catch (error) {
      if (isMissing(error)) return undefined;
      throw error;
    }
    for (const [id, type] of folders.sort(([a], [b]) => b.localeCompare(a))) {
      if (type !== vscode.FileType.Directory || !historyId.test(id)) continue;
      const artifact = vscode.Uri.joinPath(root, id, name);
      try {
        if ((await vscode.workspace.fs.stat(artifact)).type === vscode.FileType.File) return artifact;
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    return undefined;
  }

  async openArtifact(directory: vscode.Uri, name: string): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(directory, name));
    await vscode.window.showTextDocument(document, { preview: false });
  }

  readArtifact(directory: vscode.Uri, name: string): Promise<string | undefined> {
    return this.readUri(vscode.Uri.joinPath(directory, name));
  }

  private async readUri(uri: vscode.Uri): Promise<string | undefined> {
    try {
      return decoder.decode(await vscode.workspace.fs.readFile(uri));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
      return undefined;
    }
  }

  read(name: string): Promise<string | undefined> {
    return this.readUri(this.uri(name));
  }

  async write(name: string, contents: string): Promise<void> {
    await vscode.workspace.fs.writeFile(this.uri(name), encoder.encode(contents));
  }

  async remove(name: string): Promise<void> {
    try {
      await vscode.workspace.fs.delete(this.uri(name));
    } catch (error) {
      if (!isMissing(error)) {
        throw error;
      }
    }
  }

  async open(name: string): Promise<void> {
    await this.openArtifact(this.uri(''), name);
  }

  async saveEditor(name: string): Promise<void> {
    const uri = this.uri(name).toString();
    const document = vscode.workspace.textDocuments.find(item => item.uri.toString() === uri);
    if (document?.isDirty && !await document.save()) {
      throw new Error(`Could not save ${name}.`);
    }
  }

  watchStatus(onChange: () => void): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(this.folder, '**/.agent-team/.step-status.json'),
      false, false, true,
    );
    const notify = (uri: vscode.Uri) => {
      if (uri.toString() === this.uri(statusFile).toString()) {
        onChange();
      }
    };
    return vscode.Disposable.from(watcher, watcher.onDidCreate(notify), watcher.onDidChange(notify));
  }

  async readStatus(): Promise<StepState | undefined> {
    const contents = await this.read(statusFile);
    if (!contents) {
      return undefined;
    }
    const status = JSON.parse(contents) as Partial<StepState> | null;
    if (isRoleId(status?.role) && typeof status.runId === 'string'
      && typeof status.exitCode === 'number' && Number.isInteger(status.exitCode)
      && typeof status.finishedAt === 'string') {
      return status as StepState;
    }
    return undefined;
  }
}
