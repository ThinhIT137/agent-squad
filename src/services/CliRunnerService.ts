import * as vscode from 'vscode';
import { isCustomRole, RoleConfig, RoleId } from '../types/agent';
import { StorageService } from './StorageService';

const windows = process.platform === 'win32';
const statusName = '.step-status.json';
const outputCapture = '.codex-response.md';

export function logFileFor(role: RoleId): string {
  return `.log-${role}.txt`;
}

export class CliRunnerService implements vscode.Disposable {
  private readonly terminals = new Map<RoleId, vscode.Terminal>();
  private readonly interactive = new Map<'agy' | 'codex', vscode.Terminal>();

  constructor(private readonly storage: StorageService) {}

  usesReadOnly(config: RoleConfig): boolean {
    if (config.engine !== 'codex' || config.role === 'developer') {
      return false;
    }
    if (isCustomRole(config.role)) {
      return !config.workspaceWrite;
    }
    return config.role === 'ba' || !vscode.workspace
      .getConfiguration('glassbox', this.storage.folder.uri)
      .get<boolean>('testerWorkspaceWrite', false);
  }

  async run(config: RoleConfig, runId: string, inputFile: string, readOnly: boolean, invocation?: string): Promise<void> {
    if (config.engine === 'none') {
      throw new Error('Assign an agent before running this step.');
    }

    const task = readOnly
      ? "Read .agent-team/" + inputFile + " and follow its instructions. Return the Markdown handoff as your final response."
      : "Read .agent-team/" + inputFile + " and follow its instructions. Write the handoff to .agent-team/" + config.outputFile + ".";
    const instruction = invocation ? invocation + ' ' + task : task;
    const args = config.engine === 'agy'
      ? ['-p', instruction]
      : ['exec', '-s', readOnly ? 'read-only' : 'workspace-write',
        ...(readOnly ? ['--output-last-message', '.agent-team/' + outputCapture] : []), instruction];

    await this.storage.remove(statusName);
    await this.storage.write(logFileFor(config.role), '');
    if (readOnly) {
      await this.storage.remove(outputCapture);
    }
    const scriptName = windows ? '.run-current.ps1' : '.run-current.sh';
    const script = windows
      ? this.powerShell(config, args, runId, readOnly)
      : this.posixShell(config, args, runId, readOnly);
    await this.storage.write(scriptName, script);

    const scriptPath = this.storage.uri(scriptName).fsPath;
    if (/[\r\n]/.test(scriptPath)) {
      throw new Error('The workspace path contains a line break.');
    }
    const command = windows
      ? "& " + this.quotePowerShell(scriptPath)
      : '/bin/sh ' + this.quoteShell(scriptPath);
    const terminal = this.terminals.get(config.role) ?? vscode.window.createTerminal({
      name: '[GlassBox - ' + config.title + ']',
      cwd: this.storage.folder.uri,
      shellPath: windows ? 'powershell.exe' : '/bin/sh',
      shellArgs: windows ? ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'] : [],
    });
    this.terminals.set(config.role, terminal);
    terminal.show(true);
    terminal.sendText(command);
  }

  async openInteractive(engine: 'agy' | 'codex', command: string): Promise<void> {
    await vscode.env.clipboard.writeText(command);
    let terminal = this.interactive.get(engine);
    if (!terminal) {
      terminal = vscode.window.createTerminal({ name: `[GlassBox - ${engine} Interactive]`, cwd: this.storage.folder.uri });
      this.interactive.set(engine, terminal);
      terminal.sendText(engine);
    }
    terminal.show();
    void vscode.window.showInformationMessage(`Copied ${command}. Paste it into the ${engine} session to run it.`);
  }

  forget(terminal: vscode.Terminal): RoleId | undefined {
    for (const [engine, current] of this.interactive) {
      if (terminal === current) {
        this.interactive.delete(engine);
      }
    }
    for (const [role, current] of this.terminals) {
      if (terminal === current) {
        this.terminals.delete(role);
        return role;
      }
    }
    return undefined;
  }

  closeRole(role: RoleId): void {
    const terminal = this.terminals.get(role);
    this.terminals.delete(role);
    terminal?.dispose();
  }

  showRole(role: RoleId): void {
    this.terminals.get(role)?.show();
  }

  private quotePowerShell(value: string): string {
    return "'" + value.replace(/'/g, "''") + "'";
  }

  private quoteShell(value: string): string {
    return "'" + value.replace(/'/g, "'\\''") + "'";
  }

  private powerShell(config: RoleConfig, args: string[], runId: string, capture: boolean): string {
    const invocation = [config.engine, ...args].map(value => this.quotePowerShell(value)).join(' ');
    return [
      "$ErrorActionPreference = 'Stop'",
      "$code = 130",
      "$pushed = $false",
      "$log = $null",
      "try {",
      "  Push-Location -LiteralPath (Split-Path -Parent $PSScriptRoot)",
      "  $pushed = $true",
      "  $log = [IO.StreamWriter]::new((Join-Path $PSScriptRoot '" + logFileFor(config.role) + "'), $true)",
      "  $log.AutoFlush = $true",
      "  $global:LASTEXITCODE = 1",
      "  $null = Get-Command " + this.quotePowerShell(config.engine) + " -ErrorAction Stop",
      "  $ErrorActionPreference = 'Continue'",
      "  & " + invocation + " 2>&1 | ForEach-Object {",
      "    $line = [string] $_",
      "    $log.WriteLine($line)",
      "    Write-Host $line",
      "  }",
      "  $code = $LASTEXITCODE",
      "  $ErrorActionPreference = 'Stop'",
      ...(capture ? [
        "  if ($code -eq 0) {",
        "    $code = 1",
        "    Move-Item -Force -LiteralPath (Join-Path $PSScriptRoot '" + outputCapture + "') -Destination (Join-Path $PSScriptRoot '" + config.outputFile + "')",
        "    $code = 0",
        "  }",
      ] : []),
      "} catch {",
      "  $code = 1",
      "  if ($log) { $log.WriteLine([string] $_) }",
      "  Write-Host $_ -ForegroundColor Red",
      "} finally {",
      "  if ($log) { $log.Dispose() }",
      "  if ($pushed) { Pop-Location }",
      "  $status = @{ role = '" + config.role + "'; runId = '" + runId + "'; exitCode = $code; finishedAt = [DateTime]::UtcNow.ToString('o') }",
      "  $temporary = Join-Path $PSScriptRoot '" + statusName + ".tmp'",
      "  [IO.File]::WriteAllText($temporary, ($status | ConvertTo-Json -Compress))",
      "  Move-Item -Force -LiteralPath $temporary -Destination (Join-Path $PSScriptRoot '" + statusName + "')",
      "}",
      "",
    ].join('\n');
  }

  private posixShell(config: RoleConfig, args: string[], runId: string, capture: boolean): string {
    const invocation = [config.engine, ...args].map(value => this.quoteShell(value)).join(' ');
    return [
      '#!/bin/sh',
      'cd -- "$(dirname -- "$0")/.." || exit 1',
      'finish() {',
      '  code=$?',
      '  trap - EXIT HUP INT TERM',
      '  printf \'{"role":"%s","runId":"%s","exitCode":%s,"finishedAt":"%s"}\\n\' '
        + config.role + ' ' + runId + ' "$code" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > .agent-team/' + statusName + '.tmp',
      '  mv -f .agent-team/' + statusName + '.tmp .agent-team/' + statusName,
      '  exit "$code"',
      '}',
      'trap finish EXIT',
      "trap 'exit 130' INT",
      "trap 'exit 143' TERM",
      "trap 'exit 129' HUP",
      'result=.agent-team/.exit-' + runId,
      '( ' + invocation + '; printf "%s\n" "$?" > "$result" ) 2>&1 | tee -a .agent-team/' + logFileFor(config.role),
      'code=1',
      'if [ -f "$result" ]; then read -r code < "$result"; rm -f "$result"; fi',
      ...(capture ? [
        'if [ "$code" -eq 0 ]; then',
        '  mv -f .agent-team/' + outputCapture + ' .agent-team/' + config.outputFile,
        '  code=$?',
        'fi',
      ] : []),
      'exit "$code"',
      '',
    ].join('\n');
  }

  dispose(): void {
    for (const terminal of this.terminals.values()) {
      terminal.dispose();
    }
    this.terminals.clear();
    for (const terminal of this.interactive.values()) {
      terminal.dispose();
    }
    this.interactive.clear();
  }
}
