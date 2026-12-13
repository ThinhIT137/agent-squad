import * as vscode from 'vscode';
import { OrchestratorController } from '../app/OrchestratorController';
import { engineLabels, requestFile, RoleId, StepStatus } from '../types/agent';

class TeamItem extends vscode.TreeItem {
  role?: RoleId;

  constructor(label: string, readonly children?: TeamItem[]) {
    super(label, children ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None);
  }
}

const statusIcons: Record<StepStatus, string> = {
  idle: 'circle-outline',
  running: 'loading~spin',
  waiting_approval: 'bell',
  completed: 'pass',
  failed: 'error',
};

function action(label: string, icon: string, command?: string, args?: unknown[]): TeamItem {
  const item = new TeamItem(label);
  item.iconPath = new vscode.ThemeIcon(icon);
  if (command) {
    item.command = { command: `glassbox.${command}`, title: label, arguments: args };
  }
  return item;
}

export class TeamTreeProvider implements vscode.TreeDataProvider<TeamItem>, vscode.Disposable {
  private readonly changes = new vscode.EventEmitter<void>();
  private readonly subscription: vscode.Disposable;
  readonly onDidChangeTreeData = this.changes.event;

  constructor(private readonly controller: OrchestratorController) {
    this.subscription = controller.onDidChange(() => this.changes.fire());
  }

  getTreeItem(item: TeamItem): vscode.TreeItem {
    return item;
  }

  getChildren(item?: TeamItem): TeamItem[] {
    if (item) {
      return item.children ?? [];
    }
    const { config, state, folder } = this.controller;
    const assignment = config.roles.map(({ role, title, engine, status }) => {
      const row = action(title, statusIcons[status], 'setAgent', [role]);
      row.id = role;
      row.role = role;
      row.contextValue = 'glassbox.position';
      row.description = engineLabels[engine];
      row.tooltip = `${title} · ${engineLabels[engine]} · ${status.replaceAll('_', ' ')}`;
      return row;
    });
    const approve = action(
      'Approve & Run Next Step', state.pending ? 'check' : 'circle-slash',
      state.pending ? 'approve' : undefined,
    );
    approve.tooltip = state.pending ? 'Save edits and run the next role' : 'No step is awaiting approval';
    if (state.pending) {
      approve.iconPath = new vscode.ThemeIcon('check', new vscode.ThemeColor('testing.iconPassed'));
    }

    const controls = [
      action('Start New Task', 'play', state.active || !config.roles.length ? undefined : 'start'),
      action('Show Agents in Console', 'layout', 'openAgents'),
      action('Task History', 'history', 'history'),
      approve,
      action(config.autoApprove ? 'Mode: Auto-Run' : 'Mode: Manual Approval', 'settings-gear', 'toggleMode'),
    ];
    if (!folder || (vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
      const workspace = action('Select Workspace Folder', 'folder', 'selectWorkspace');
      workspace.description = folder?.name;
      controls.push(workspace);
    }

    const request = action(requestFile, 'markdown', 'openFile', [requestFile]);
    request.description = 'Original request';
    const handoffs = config.roles.map(({ title, outputFile }) => {
      const row = action(outputFile, 'markdown', 'openFile', [outputFile]);
      row.description = title;
      return row;
    });
    return [
      new TeamItem('Roles Assignment', [...assignment, action('Add Position', 'add', 'addRole')]),
      new TeamItem('Workflow Controls', controls),
      new TeamItem('Handoff Prompts', [request, ...handoffs]),
    ];
  }

  dispose(): void {
    this.subscription.dispose();
    this.changes.dispose();
  }
}
