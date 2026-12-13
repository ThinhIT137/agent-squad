import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { exec } from 'node:child_process';
import { BuiltInRole } from './agent';

export const stages = ['analysis', 'test-design', 'build-brief', 'implementation', 'qa-brief', 'qa', 'browser', 'fix-brief'] as const;
export type Stage = typeof stages[number];

export const stageRoles: Record<Stage, BuiltInRole> = {
  analysis: 'ba', 'test-design': 'tester', 'build-brief': 'ba', implementation: 'developer',
  'qa-brief': 'ba', qa: 'tester', browser: 'ba', 'fix-brief': 'ba',
};

export const stageInstructions: Record<Stage, string> = {
  analysis: 'Define acceptance criteria and test cases for Tester. Do not change source code.',
  'test-design': 'Write real regression test files before implementation. Do not change production code or existing test expectations. Run the designated test command. The new tests must detect the missing behavior. Include a fenced JSON object with verdict ("red" or "blocked"), files (array of workspace-relative test paths), and evidence (specific failed assertions or environment error).',
  'build-brief': 'Review the test-design report and verified red run. Prepare the implementation handoff for Developer. Do not edit tests or product code.',
  implementation: 'Implement the approved BA handoff, including any outstanding QA/browser findings. Do not modify any acceptance tests or weaken how they are run. Report changes and commands.',
  'qa-brief': 'Review the implementation and instruct Tester to run the original frozen acceptance suite. Do not edit code or tests.',
  qa: 'Run the designated test command against the original frozen tests and relevant regression tests. Do not modify source or tests. Include a fenced JSON object with verdict ("pass", "fail", or "blocked") and evidence (assertions, outcomes and environment issues).',
  browser: 'Use the project documentation to start a local app instance if needed. Use the real browser to exercise the running app against the acceptance criteria. Include a fenced JSON object with verdict ("pass", "fail", or "blocked"), evidence (observed user behavior), url (actual HTTP(S) address), and actions (array of actions performed and what happened). Include screenshots if available. Use blocked when the app or real browser is unavailable. Do not change code or tests.',
  'fix-brief': 'Review the failed QA or browser evidence. Write a corrective handoff for Developer with reproducible observations and expected behavior. Do not modify tests or product code.',
};

export interface TestFirstRun {
  stage: Stage;
  round: number;
  command: string;
  files: Map<string, string>;
  initialTests: Map<string, string>;
  reports: string[];
  blocked?: string;
  done?: boolean;
}

export function reportFor(run: TestFirstRun): string {
  return `tf-${run.round}-${run.stage}.md`;
}

export function parseReport(markdown: string): { verdict: string; evidence: string; files?: unknown; url?: unknown; actions?: unknown } {
  const blocks = [...markdown.matchAll(/^\x60{3}json[^\S\r\n]*\r?\n([\s\S]*?)^\x60{3}/gmi)];
  const report = JSON.parse(blocks.at(-1)?.[1] ?? 'null');
  if (!report || typeof report.verdict !== 'string' || typeof report.evidence !== 'string' || !report.evidence.trim()) {
    throw new Error('The report needs a JSON verdict with explicit evidence.');
  }
  return report;
}

export function verifyBrowserEvidence(url: unknown, actions: unknown): void {
  const target = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
  if (!target || !['http:', 'https:'].includes(target.protocol)
    || !Array.isArray(actions) || !actions.length || actions.some(action => typeof action !== 'string' || !action.trim())) {
    throw new Error('Browser acceptance requires the tested URL and the actions actually performed.');
  }
}

export async function hashTests(workspace: string, files: unknown): Promise<Map<string, string>> {
  if (!Array.isArray(files) || files.length === 0 || files.length > 100 || files.some(file => typeof file !== 'string')) {
    throw new Error('Tester must report between 1 and 100 test files.');
  }
  const root = await realpath(workspace);
  const hashes = new Map<string, string>();
  for (const file of new Set<string>(files)) {
    const parts = file.split(/[\\/]/);
    if (!file || isAbsolute(file) || parts.includes('..') || parts.includes('.git') || parts.includes('.agent-team')
      || !/(?:^|[/.\\_-])(?:tests?|spec|__tests__)(?:$|[/.\\_-])/i.test(file)) {
      throw new Error(`Invalid test path: ${file}`);
    }
    const path = await realpath(resolve(root, file));
    const inside = relative(root, path);
    if (!inside || inside === '..' || inside.startsWith('..' + sep) || isAbsolute(inside)) {
      throw new Error(`Test file must be inside the workspace: ${file}`);
    }
    const info = await stat(path);
    if (!info.isFile() || info.size > 5 * 1024 * 1024) {
      throw new Error(`Invalid test file: ${file}`);
    }
    hashes.set(file, createHash('sha256').update(await readFile(path)).digest('hex'));
  }
  return hashes;
}

export async function verifyTests(workspace: string, frozen: Map<string, string>): Promise<void> {
  const actual = await hashTests(workspace, [...frozen.keys()]);
  for (const [file, hash] of frozen) {
    if (actual.get(file) !== hash) {
      throw new Error(`The approved test changed: ${file}. Restore it to continue.`);
    }
  }
}

export function runTestCommand(command: string, cwd: string): Promise<{ code: number | null; output: string }> {
  return new Promise(resolveRun => {
    exec(command, { cwd, timeout: 120_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        resolveRun({
          code: error ? typeof error.code === 'number' ? error.code : null : 0,
          output: [stdout, stderr, error?.message].filter(Boolean).join('\n'),
        });
      });
  });
}
