export type Row = Record<string, unknown>;
export const result = (id: string, content: unknown, toolUseResult?: Row, at?: number): Row =>
  ({ type: 'user', ...(at ? { timestamp: new Date(at).toISOString() } : {}), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] }, toolUseResult });
export const says = (text: string): Row => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn' } });
export const ended = (id: string, status: string): Row =>
  ({ type: 'user', message: { role: 'user', content: `<task-notification>\n<task-id>b1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n</task-notification>` } });
export const jsonl = (...rows: Row[]) => rows.map((r) => JSON.stringify(r) + '\n').join('');

export const shell = result('toolu_1', 'Command running in background with ID: b1. Output is being written to: x', { backgroundTaskId: 'b1' });
export const moved = result('toolu_1', '12 passed\nCommand did not complete within its 120s timeout and was moved to the background (ID: b1).', { backgroundTaskId: 'b1' });
export const agent = result('toolu_1', [{ type: 'text', text: 'Async agent launched successfully.\nagentId: b1' }], { status: 'async_launched', agentId: 'b1' });
export const workflow = result('toolu_1', 'Workflow launched in background. Task ID: b1');
export const kinds: [string, Row][] = [['a background command', shell], ['a command moved to the background', moved], ['a subagent', agent], ['a workflow', workflow]];
