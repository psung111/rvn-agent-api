/**
 * Offline archive verification (v0.68.0) — the detailed counterpart of
 * `verifyArchive` in archive.ts, for the operator CLI's `verify-archive`
 * command. `verifyArchive` answers with a single seq, which conflates a
 * header that disagrees with its entries, a gap in the seq range, and a
 * broken hash link; an operator holding a file from cold storage needs to
 * know WHICH of those failed. This module parses an untrusted document
 * (shape first — a truncated or hand-edited file is a verdict, never a
 * throw), then checks, in order: header fields against the entries, seq
 * contiguity, and the internal hash chain from the archive's prevHash.
 *
 * It also assesses continuity against the live retained chain from the
 * two facts `GET /v1/audit` can prove without shipping the whole chain:
 * the oldest retained entry and the newest-first tail. The verdicts are
 * deliberately three-valued — `proven`, `broken`, `indeterminate` —
 * because "the boundary entry is not in the returned tail and the chain
 * was never pruned past this archive" is not evidence of tampering, and
 * reporting it as broken would send an operator chasing a phantom.
 */
import { verifyChain, type AuditEntry } from '../audit.js';
import type { AuditArchive } from './archive.js';

export type ArchiveVerdict =
  | { ok: true; archive: AuditArchive }
  | { ok: false; error: string };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isAuditEntry(v: unknown): v is AuditEntry {
  return (
    isRecord(v) &&
    Number.isInteger(v.seq) &&
    (v.seq as number) >= 0 &&
    typeof v.prevHash === 'string' &&
    typeof v.hash === 'string' &&
    typeof v.atMs === 'number' &&
    Number.isFinite(v.atMs) &&
    typeof v.kind === 'string' &&
    typeof v.intentId === 'string' &&
    typeof v.agentId === 'string' &&
    isRecord(v.detail)
  );
}

/**
 * Parse and verify one archive document. Never throws: every failure is
 * a verdict naming the specific disagreement.
 */
export function verifyArchiveDocument(doc: unknown): ArchiveVerdict {
  if (!isRecord(doc)) return { ok: false, error: 'document is not a JSON object' };
  if (doc.version !== 1) {
    return { ok: false, error: `unsupported archive version ${JSON.stringify(doc.version)} (expected 1)` };
  }
  if (typeof doc.exportedAtMs !== 'number' || !Number.isFinite(doc.exportedAtMs)) {
    return { ok: false, error: 'header exportedAtMs is missing or not a number' };
  }
  if (!Number.isInteger(doc.firstSeq) || !Number.isInteger(doc.lastSeq)) {
    return { ok: false, error: 'header firstSeq/lastSeq are missing or not integers' };
  }
  if (typeof doc.prevHash !== 'string' || doc.prevHash === '') {
    return { ok: false, error: 'header prevHash is missing or not a string' };
  }
  if (typeof doc.headHash !== 'string' || doc.headHash === '') {
    return { ok: false, error: 'header headHash is missing or not a string' };
  }
  if (!Array.isArray(doc.entries) || doc.entries.length === 0) {
    return { ok: false, error: 'archive carries no entries' };
  }
  for (let i = 0; i < doc.entries.length; i++) {
    if (!isAuditEntry(doc.entries[i])) {
      return { ok: false, error: `entry at index ${i} is malformed (seq/prevHash/hash/atMs/kind/intentId/agentId/detail)` };
    }
  }
  const archive = doc as unknown as AuditArchive;
  const entries = archive.entries;
  const first = entries[0]!;
  const last = entries[entries.length - 1]!;
  if (archive.firstSeq !== first.seq) {
    return { ok: false, error: `header firstSeq ${archive.firstSeq} does not match first entry seq ${first.seq}` };
  }
  if (archive.lastSeq !== last.seq) {
    return { ok: false, error: `header lastSeq ${archive.lastSeq} does not match last entry seq ${last.seq}` };
  }
  if (archive.lastSeq - archive.firstSeq + 1 !== entries.length) {
    return {
      ok: false,
      error: `seq range ${archive.firstSeq}–${archive.lastSeq} spans ${archive.lastSeq - archive.firstSeq + 1} seqs but the archive holds ${entries.length} entries`,
    };
  }
  for (let i = 1; i < entries.length; i++) {
    if (entries[i]!.seq !== entries[i - 1]!.seq + 1) {
      return {
        ok: false,
        error: `entries are not contiguous: seq ${entries[i]!.seq} follows seq ${entries[i - 1]!.seq}`,
      };
    }
  }
  if (archive.prevHash !== first.prevHash) {
    return { ok: false, error: 'header prevHash does not match the first entry prevHash' };
  }
  if (archive.headHash !== last.hash) {
    return { ok: false, error: 'header headHash does not match the last entry hash' };
  }
  const broken = verifyChain(entries, archive.prevHash);
  if (broken !== -1) {
    return { ok: false, error: `internal chain is broken at seq ${broken} (hash or prevHash link does not recompute)` };
  }
  return { ok: true, archive };
}

/**
 * Check that a set of verified archives (any order — sorted by firstSeq
 * here) forms one unbroken run: each archive starts exactly where the
 * previous ended, in seq and in hash. Returns the sorted archives, or
 * the first gap/overlap named. A single archive trivially passes.
 */
export function chainArchives(
  archives: AuditArchive[],
): { ok: true; archives: AuditArchive[] } | { ok: false; error: string } {
  const sorted = [...archives].sort((a, b) => a.firstSeq - b.firstSeq);
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const next = sorted[i]!;
    if (next.firstSeq <= prev.lastSeq) {
      return {
        ok: false,
        error: `archives overlap: seq range ${next.firstSeq}–${next.lastSeq} starts inside ${prev.firstSeq}–${prev.lastSeq}`,
      };
    }
    if (next.firstSeq !== prev.lastSeq + 1) {
      return {
        ok: false,
        error: `gap between archives: seqs ${prev.lastSeq + 1}–${next.firstSeq - 1} are in neither archive`,
      };
    }
    if (next.prevHash !== prev.headHash) {
      return {
        ok: false,
        error: `archive starting at seq ${next.firstSeq} does not link to the previous archive head hash`,
      };
    }
  }
  return { ok: true, archives: sorted };
}

export type ContinuityVerdict =
  | { status: 'proven'; detail: string }
  | { status: 'broken'; detail: string }
  | { status: 'indeterminate'; detail: string };

/**
 * Assess continuity between the newest archive in a set and the live
 * retained chain, from the oldest retained entry (null when the chain
 * is empty) and the newest-first tail `GET /v1/audit` returns.
 *
 * Proven when the retained chain starts exactly at lastSeq + 1 linking
 * to the head hash (the post-prune shape), when the boundary entry
 * itself is in the tail and links correctly (archive not yet pruned),
 * or when nothing is retained. Broken when the retained chain starts
 * past the boundary (seqs between the archive and the retained chain
 * are unaccounted for — a later archive the operator did not pass, or
 * lost history) or the boundary entry links to a different hash.
 * Indeterminate when the archive overlaps the retained chain but the
 * boundary entry is beyond the returned tail, so neither proof nor
 * disproof is available from this read.
 */
export function assessContinuity(
  archive: AuditArchive,
  oldestRetained: AuditEntry | null,
  tailNewestFirst: AuditEntry[],
): ContinuityVerdict {
  const boundarySeq = archive.lastSeq + 1;
  if (oldestRetained === null) {
    return { status: 'proven', detail: 'the retained chain is empty — nothing left to continue' };
  }
  if (oldestRetained.seq === boundarySeq) {
    return oldestRetained.prevHash === archive.headHash
      ? {
          status: 'proven',
          detail: `retained chain starts at seq ${boundarySeq} linking to the archive head hash`,
        }
      : {
          status: 'broken',
          detail: `retained chain starts at seq ${boundarySeq} but its prevHash is not the archive head hash`,
        };
  }
  if (oldestRetained.seq > boundarySeq) {
    return {
      status: 'broken',
      detail:
        `retained chain starts at seq ${oldestRetained.seq}; seqs ${boundarySeq}–${oldestRetained.seq - 1} ` +
        'are in neither this archive set nor the retained chain (pass the later archive too, if one exists)',
    };
  }
  // The archive overlaps the retained chain (not pruned yet, or only
  // partly). The boundary entry, if the tail reaches it, decides.
  const boundary = tailNewestFirst.find((e) => e.seq === boundarySeq);
  if (boundary !== undefined) {
    return boundary.prevHash === archive.headHash
      ? {
          status: 'proven',
          detail: `entry seq ${boundarySeq} in the retained chain links to the archive head hash (archive not yet pruned)`,
        }
      : {
          status: 'broken',
          detail: `entry seq ${boundarySeq} in the retained chain does not link to the archive head hash`,
        };
  }
  const headEntry = tailNewestFirst.find((e) => e.seq === archive.lastSeq);
  if (headEntry !== undefined && headEntry.hash !== archive.headHash) {
    return {
      status: 'broken',
      detail: `retained entry seq ${archive.lastSeq} has a different hash than the archive head hash`,
    };
  }
  return {
    status: 'indeterminate',
    detail:
      `archive overlaps the retained chain (oldest retained seq ${oldestRetained.seq}) and the boundary ` +
      `entry seq ${boundarySeq} is beyond the returned audit tail — continuity cannot be proven from this read`,
  };
}
