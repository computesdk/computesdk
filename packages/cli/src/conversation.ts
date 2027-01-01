/**
 * A sandbox's conversation with its agent harness (Claude Code, OpenCode, Pi,
 * Codex): the wire shapes of `GET/POST …/messages`, shared by
 * `compute agents prompt|replies` (/api/v1/agents/{id}/messages) and
 * `compute sandboxes prompt|replies` (/api/v1/sandboxes/{id}/messages). A turn
 * runs on the sandbox after the POST answers; `--wait` polls its turn until it
 * ends. Mirrors benchmarks-platform lib/api/v1-contract (conversationSchema);
 * the API is the contract.
 */

import { readFileSync } from 'node:fs';
import pc from 'picocolors';
import type { ActionsClient } from './actions-client.js';
import { safeTerm } from './term.js';

export type TurnState = 'queued' | 'running' | 'done' | 'failed' | 'interrupted';

export interface ConversationTurn {
  id: string;
  state: TurnState;
  prompt: string;
  promptTruncated: boolean;
  reply: string | null;
  replyTruncated: boolean;
  error: string | null;
  activity: string | null;
  sessionId: string | null;
  resumed: boolean;
  by: string | null;
  createdAt: string | null;
  startedAt: string | null;
  endedAt: string | null;
  costUsd: number | null;
  numTurns: number | null;
  durationMs: number | null;
  replyPath: string;
}

export interface Conversation {
  agent: string;
  setup: 'running' | 'ready' | 'failed' | null;
  sessionId: string | null;
  busy: string | null;
  agentDown: boolean;
  /** Newest first. */
  turns: ConversationTurn[];
}

/** A turn that may still change. */
export const turnActive = (t: ConversationTurn): boolean => t.state === 'queued' || t.state === 'running';

/** How often `--wait` reads the conversation again, and how it sleeps (tests stub both). */
export const polling = {
  intervalMs: 2_000,
  sleep: (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** The message a prompt command sends: the argument, or `--file` (`-` for stdin). */
export function messageFrom(arg: string | undefined, file: string | undefined): string {
  if (arg !== undefined && file !== undefined) throw new Error('Pass the message or --file, not both.');
  const text = file !== undefined ? readFileSync(file === '-' ? 0 : file, 'utf8') : arg;
  if (text === undefined || !text.trim()) throw new Error('A message is required: pass it as an argument or with --file.');
  return text;
}

export function printTurn(t: ConversationTurn): void {
  const tone = t.state === 'done' ? pc.green : t.state === 'failed' || t.state === 'interrupted' ? pc.red : pc.yellow;
  const meta = [
    t.sessionId ? `session ${safeTerm(t.sessionId)}` : null,
    t.durationMs !== null ? `${(t.durationMs / 1000).toFixed(1)}s` : null,
    t.costUsd !== null ? `$${t.costUsd.toFixed(4)}` : null,
  ].filter(Boolean).join('  ');
  console.log(`turn ${safeTerm(t.id || '—')}  ${tone(safeTerm(t.state))}${meta ? `  ${pc.dim(meta)}` : ''}`);
  console.log(pc.dim(`  > ${safeTerm(t.prompt.length > 200 ? `${t.prompt.slice(0, 200)}…` : t.prompt)}`));
  if (turnActive(t) && t.activity) console.log(pc.dim(`  … ${safeTerm(t.activity)}`));
  if (t.reply !== null) {
    console.log(safeTerm(t.reply));
    if (t.replyTruncated) console.log(pc.dim(`  (truncated: read this turn alone with --turn ${safeTerm(t.id)}, or ${safeTerm(t.replyPath)} on the sandbox)`));
  }
  if (t.error) console.log(pc.red(`  ${safeTerm(t.error)}`));
}

export function printConversation(c: Conversation): void {
  const state = [
    `agent ${safeTerm(c.agent)}`,
    c.setup ? `setup ${safeTerm(c.setup)}` : null,
    c.sessionId ? `session ${safeTerm(c.sessionId)}` : null,
    c.busy ? `busy with ${safeTerm(c.busy)}` : null,
    c.agentDown ? pc.red('agent not answering') : null,
  ].filter(Boolean).join('  ');
  console.log(pc.dim(state));
  if (c.turns.length === 0) console.log('No turns yet.');
  for (const t of c.turns) printTurn(t);
}

/** Reads `…/messages` (optionally one turn). */
export function readConversation(c: ActionsClient, base: string, q: { limit?: string; turnId?: string } = {}): Promise<{ conversation: Conversation }> {
  return c.get<{ conversation: Conversation }>(`${base}/messages`, { limit: q.limit, turnId: q.turnId });
}

/**
 * Polls `…/messages` until the turn (`turnId`, else the newest) ends or the
 * budget runs out; returns the last read. Progress goes to stderr unless quiet.
 */
export async function waitForTurn(
  c: ActionsClient,
  base: string,
  { turnId, limit, budgetMs, quiet }: { turnId?: string; limit?: string; budgetMs: number; quiet?: boolean },
): Promise<{ conversation: Conversation; turn: ConversationTurn | null; timedOut: boolean }> {
  const until = Date.now() + budgetMs;
  let lastActivity: string | null = null;
  for (;;) {
    const { conversation } = await readConversation(c, base, { turnId, limit });
    const turn = (turnId ? conversation.turns.find((t) => t.id === turnId) : conversation.turns[0]) ?? null;
    if (!turn || !turnActive(turn)) return { conversation, turn, timedOut: false };
    if (!quiet && turn.activity && turn.activity !== lastActivity) {
      lastActivity = turn.activity;
      console.error(pc.dim(`… ${safeTerm(turn.activity)}`));
    }
    if (Date.now() >= until) return { conversation, turn, timedOut: true };
    await polling.sleep(Math.max(0, Math.min(polling.intervalMs, until - Date.now())));
  }
}

/** Exit 1 unless the turn ended done (failed, interrupted, still running at the budget). */
export function turnExitCode(turn: ConversationTurn | null, timedOut: boolean): number | undefined {
  if (timedOut) return 1;
  return turn && turn.state !== 'done' ? 1 : undefined;
}
