/**
 * Webhook dead letters (v0.58.0): a delivery that exhausted its retries
 * is persisted instead of vanishing, so an operator can replay it once
 * the endpoint recovers (POST /v1/webhooks/dead-letters/:id/replay)
 * instead of the downstream system silently missing a decision or
 * execution.
 *
 * The record carries everything a replay needs — the endpoint and the
 * exact payload as first sent — plus the bookkeeping an operator wants
 * before replaying: how many attempts were made, the last error, and
 * how many replays have been tried. `resolvedAtMs` is set when a replay
 * finally lands; until then the letter is pending. The payload carries
 * only public intent facts (see dispatcher.ts), never a secret: a replay
 * is signed with the endpoint's current secret, not a stored one.
 */
import { randomUUID } from 'node:crypto';
import type { WebhookEvent, WebhookPayload } from './dispatcher.js';

export interface WebhookDeadLetter {
  id: string;
  event: WebhookEvent;
  /** The endpoint URL that did not accept the event. */
  endpoint: string;
  /** The payload exactly as first sent (same atMs on every replay). */
  payload: WebhookPayload;
  /** Total send attempts so far: the original delivery plus replays. */
  attempts: number;
  /** Last failure seen (HTTP status or network error message). */
  lastError: string;
  createdAtMs: number;
  updatedAtMs: number;
  /** How many replay calls have been made against this letter. */
  replayCount: number;
  lastReplayAtMs?: number;
  /** Set when a replay landed; absent while the letter is pending. */
  resolvedAtMs?: number;
}

/** Build a pending dead letter from one failed delivery. */
export function newDeadLetter(
  failure: { endpoint: string; payload: WebhookPayload; attempts: number; error: string },
  nowMs: number = Date.now(),
): WebhookDeadLetter {
  return {
    id: randomUUID(),
    event: failure.payload.event,
    endpoint: failure.endpoint,
    payload: failure.payload,
    attempts: failure.attempts,
    lastError: failure.error,
    createdAtMs: nowMs,
    updatedAtMs: nowMs,
    replayCount: 0,
  };
}
