import * as vscode from 'vscode';
import { OrchestratorController } from './app/OrchestratorController';
import { TeamTreeProvider } from './providers/TeamTreeProvider';
import { RunViewProvider } from './providers/RunViewProvider';
import { isRoleId, RoleId } from './types/agent';

function getMenuRole(item: unknown): RoleId | undefined {
  if (item && typeof item === 'object' && 'role' in item && isRoleId(item.role)) {
    return item.role;
  }
  return undefined;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const controller = new OrchestratorController();
  const provider = new TeamTreeProvider(controller);
  const runView = new RunViewProvider(controller);
  const register = (id: string, action: (argument: unknown) => Promise<void>) =>
    vscode.commands.registerCommand(`glassbox.${id}`, (argument: unknown) =>
      controller.enqueue(() => action(argument)));

  context.subscriptions.push(
    controller,
    provider,
    vscode.window.createTreeView('glassbox.team', { treeDataProvider: provider }),
    vscode.window.registerWebviewViewProvider('glassbox.run', runView,
      { webviewOptions: { retainContextWhenHidden: true } }),
    register('start', () => runView.focusComposer()),
    register('openAgents', () => runView.openAgents()),
    register('openAgent', async item => {
      const role = getMenuRole(item);
      if (role) await runView.openAgents(role);
    }),
    register('history', () => runView.openHistory()),
    register('approve', () => controller.approve()),
    register('toggleMode', () => controller.toggleMode()),
    register('selectWorkspace', () => controller.selectWorkspace()),
    register('setAgent', async argument => {
      if (isRoleId(argument)) {
        await controller.assign(argument);
      }
    }),
    register('addRole', () => controller.configureRole()),
    register('editRole', async item => {
      const role = getMenuRole(item);
      if (role) {
        await controller.configureRole(role);
      }
    }),
    register('removeRole', async item => {
      const role = getMenuRole(item);
      if (role) {
        await controller.removeRole(role);
      }
    }),
    register('openFile', async argument => {
      const file = controller.handoffFiles.find(value => value === argument);
      if (file) {
        await controller.openFile(file);
      }
    }),
  );

  const folders = vscode.workspace.workspaceFolders;
  if (folders?.length === 1) {
    await controller.enqueue(() => controller.useWorkspace(folders[0]));
  }
}
