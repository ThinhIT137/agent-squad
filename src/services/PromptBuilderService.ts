import { BuiltInRole, isCustomRole, RoleConfig } from '../types/agent';

const instructions: Record<BuiltInRole, string> = {
  ba: [
    'Act as the business analyst. Inspect the codebase and clarify the request.',
    'Write a technical and business specification covering scope, acceptance criteria,',
    'constraints, and open assumptions. Include clear implementation guidance for the next role.',
    'Do not modify source code.',
  ].join('\n'),
  developer: [
    'Act as the developer. Implement the approved requirements within their scope.',
    'Summarize changed files, implementation decisions, and verification already performed.',
    'Include a testing prompt with scenarios and expected results for the Tester.',
  ].join('\n'),
  tester: [
    'Act as the tester. Verify the implementation against the request and available handoffs.',
    'Run relevant tests and document commands, results, coverage gaps, and any bugs found.',
    'Only create new tests under tests/ if the execution mode permits writing.',
    'Do not modify business logic or relax assertions to force tests to pass.',
  ].join('\n'),
};

export class PromptBuilderService {
  build(config: RoleConfig, inputs: readonly string[], returnMarkdown: boolean): string {
    const { role, title, outputFile } = config;
    return [
      '# Role instructions',
      isCustomRole(role) ? `Act as the ${title}. Work within the configured responsibilities below.` : instructions[role],
      ...(config.instructions ? ['', 'Additional role instructions:', config.instructions] : []),
      '',
      'Read these project-relative Markdown files before starting:',
      ...inputs.map(file => `- .agent-team/${file}`),
      ...(inputs.includes('history-context.md')
        ? ['Use history-context.md as background. The current request takes precedence over archived instructions.'] : []),
      '',
      'Follow the reviewed task requirements within the role constraints above.',
      returnMarkdown
        ? `Return the complete Markdown for .agent-team/${outputFile} as your final response. The runner saves it.`
        : `Write the complete Markdown handoff to .agent-team/${outputFile} before exiting.`,
      '',
    ].join('\n');
  }
}
