export const builtInRoles = ['ba', 'developer', 'tester'] as const;
export const engines = ['agy', 'codex', 'none'] as const;

export type BuiltInRole = typeof builtInRoles[number];
export type RoleId = BuiltInRole | `step-${string}`;
export type AgentEngine = typeof engines[number];
export type StepStatus = 'idle' | 'running' | 'waiting_approval' | 'completed' | 'failed';

export interface RoleConfig {
  role: RoleId;
  title: string;
  engine: AgentEngine;
  instructions: string;
  workspaceWrite?: boolean;
  status: StepStatus;
  outputFile: string;
}

export interface PipelineConfig {
  autoApprove: boolean;
  roles: RoleConfig[];
}

export interface StepState {
  role: RoleId;
  runId: string;
  exitCode: number;
  finishedAt: string;
}

export interface PipelineState {
  active?: { role: RoleId; runId: string };
  pending?: { role: RoleId; handoff?: string };
}

export const requestFile = '00-user-request.md';
const builtInOutputs: Record<BuiltInRole, string> = {
  ba: '01-ba-handoff.md',
  developer: '02-dev-handoff.md',
  tester: '03-qa-report.md',
};

export function isCustomRole(role: RoleId): role is `step-${string}` {
  return role.startsWith('step-');
}

export function isRoleId(value: unknown): value is RoleId {
  return typeof value === 'string'
    && (builtInRoles.some(role => role === value) || /^step-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value));
}

export function outputFileFor(role: RoleId): string {
  return isCustomRole(role) ? `${role}-handoff.md` : builtInOutputs[role];
}

export const engineLabels: Record<AgentEngine, string> = {
  agy: 'Antigravity (agy)',
  codex: 'Codex (codex)',
  none: 'Unassigned',
};

export function defaultConfig(): PipelineConfig {
  return {
    autoApprove: false,
    roles: [
      { role: 'ba', title: 'Business Analyst (BA)', engine: 'agy', instructions: '', status: 'idle', outputFile: builtInOutputs.ba },
      { role: 'developer', title: 'Developer', engine: 'codex', instructions: '', status: 'idle', outputFile: builtInOutputs.developer },
      { role: 'tester', title: 'Tester (QA)', engine: 'codex', instructions: '', status: 'idle', outputFile: builtInOutputs.tester },
    ],
  };
}
