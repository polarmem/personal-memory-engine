/**
 * Sleep-Like Offline Memory Consolidation Engine (Cron Trigger + Manual API/MCP).
 *
 * Strictly obeys Evidence Immutability: never mutates or deletes raw episodes.
 * Long-term behavioral abstractions are created exclusively as `model_inference`
 * with `review_status = 'pending_confirmation'` (never auto-solidified as facts).
 */

import { lexicalJaccardSimilarity } from '@pme/shared';
import type { ConsolidationOptions, ConsolidationRunRecord } from '@pme/shared';
import type { AuthContext, WorkerEnv } from '../env.js';
import { generateId } from '../auth/crypto.js';
import { writeAuditLog } from '../auth/middleware.js';
import { createMemory, listMemories, updateMemory } from './store.js';
import { flushVectorOutbox } from './vectorIndex.js';

export async function runConsolidation(
  db: D1Database,
  env: WorkerEnv,
  auth: AuthContext,
  options: ConsolidationOptions = {},
): Promise<{ run: ConsolidationRunRecord; details: Record<string, unknown> }> {
  const startedAt = Date.now();
  const runId = generateId('cons');
  const dryRun = Boolean(options.dryRun);
  const maxSessions = Math.max(1, Math.min(100, options.maxSessions ?? 20));

  if (!dryRun) {
    await db
      .prepare(
        `INSERT INTO consolidation_runs (id, user_id, started_at, finished_at, status, counts_json, duration_ms)
         VALUES (?, ?, ?, NULL, 'running', '{}', NULL)`,
      )
      .bind(runId, auth.userId, startedAt)
      .run();
  }

  const counts: Record<string, number> = {
    sessionsSummarized: 0,
    duplicatesMerged: 0,
    outdatedMarked: 0,
    patternsProposed: 0,
    importanceAdjusted: 0,
    outboxFlushed: 0,
  };

  try {
    // 1. Summarize sessions lacking fresh episode summaries (raw episodes untouched)
    const { results: sessions } = await db
      .prepare(
        `SELECT cs.id, cs.title
         FROM conversation_sessions cs
         WHERE cs.user_id = ?
           AND EXISTS (SELECT 1 FROM episodes WHERE user_id=cs.user_id AND session_id=cs.id AND role <> 'assistant')
           AND NOT EXISTS (
             SELECT 1 FROM episode_summaries es JOIN summary_episodes se
               ON se.user_id=es.user_id AND se.summary_id=es.id
             WHERE es.user_id=cs.user_id AND es.session_id=cs.id AND es.stale=0
               AND se.episode_id=(SELECT id FROM episodes WHERE user_id=cs.user_id AND session_id=cs.id
                                   ORDER BY created_at DESC, id DESC LIMIT 1)
           )
         ORDER BY cs.updated_at DESC
         LIMIT ?`,
      )
      .bind(auth.userId, maxSessions)
      .all<{ id: string; title: string }>();

    for (const sess of sessions) {
      // Single-batch consistent snapshot of episode count + newest 30 episodes (REV-003)
      const [countBatch, epBatch] = await db.batch([
        db
          .prepare('SELECT count(*) AS total FROM episodes WHERE user_id = ? AND session_id = ?')
          .bind(auth.userId, sess.id),
        db
          .prepare(
            `SELECT id, role, content FROM episodes
             WHERE user_id = ? AND session_id = ?
             ORDER BY created_at DESC, id DESC LIMIT 30`,
          )
          .bind(auth.userId, sess.id),
      ]);

      const countRow = (countBatch?.results as Array<{ total: number }> | undefined)?.[0];
      const epRows = (epBatch?.results ?? []) as Array<{ id: string; role: string; content: string }>;
      const eps = [...epRows].reverse();
      const totalEps = countRow?.total ?? eps.length;
      if (eps.length === 0) continue;
      const userSnippets = eps
        .filter((e) => e.role === 'user' || e.role === 'system_import')
        .slice(-4)
        .map((e) => e.content.trim().slice(0, 140));
      if (userSnippets.length === 0) continue;

      const coverageLabel =
        totalEps > eps.length
          ? `最近 ${eps.length}/${totalEps} 条记录（局部覆盖）`
          : `共 ${totalEps} 条记录`;
      const summaryText = `会话「${sess.title}」摘要（${coverageLabel}）：${userSnippets.join('；')}`.slice(0, 2000);
      if (!dryRun) {
        const sumId = generateId('sum');
        const now = Date.now();
        // A concurrent append must not let a summary built from the old snapshot become current.
        // A concurrent consolidation covering the same latest episode wins only once.
        const latestId = epRows[0]!.id;
        const [, inserted] = await db.batch([
          db.prepare(`UPDATE episode_summaries SET stale=1, updated_at=max(created_at,?1)
            WHERE user_id=?2 AND session_id=?3 AND stale=0
              AND NOT EXISTS (SELECT 1 FROM summary_episodes
                WHERE user_id=?2 AND summary_id=episode_summaries.id AND episode_id=?4)
              AND (SELECT count(*) FROM episodes WHERE user_id=?2 AND session_id=?3)=?5`)
            .bind(now, auth.userId, sess.id, latestId, totalEps),
          db.prepare(`INSERT INTO episode_summaries (id,user_id,session_id,content,stale,created_at,updated_at)
            SELECT ?1,?2,?3,?4,0,?5,?5
            WHERE (SELECT count(*) FROM episodes WHERE user_id=?2 AND session_id=?3)=?6
              AND (SELECT id FROM episodes WHERE user_id=?2 AND session_id=?3
                   ORDER BY created_at DESC, id DESC LIMIT 1)=?7
              AND NOT EXISTS (SELECT 1 FROM episode_summaries WHERE user_id=?2 AND session_id=?3 AND stale=0)`)
            .bind(sumId, auth.userId, sess.id, summaryText, now, totalEps, latestId),
          db.prepare(`INSERT INTO summary_episodes (user_id,summary_id,episode_id)
            SELECT ?1,?2,value FROM json_each(?3)
            WHERE EXISTS (SELECT 1 FROM episode_summaries WHERE user_id=?1 AND id=?2)`)
            .bind(auth.userId, sumId, JSON.stringify(eps.map(ep => ep.id))),
        ]);
        if (!inserted?.meta.changes) continue;
      }
      counts.sessionsSummarized = (counts.sessionsSummarized ?? 0) + 1;
    }

    // 2. Active memories maintenance: outdated tagging, duplicate merge, importance reinforcement
    const activeMemories = await listMemories(db, auth.userId, { status: 'active', limit: 200 });
    const now = Date.now();
    const supersededIds = new Set<string>();

    // 2a. Outdated check
    for (const mem of activeMemories) {
      if (mem.validUntil !== null && mem.validUntil < now) {
        counts.outdatedMarked = (counts.outdatedMarked ?? 0) + 1;
        supersededIds.add(mem.id);
        if (!dryRun) {
          await updateMemory(db, env, auth, mem.id, {
            expectedVersion: mem.version,
            status: 'outdated',
          });
        }
      }
    }

    // 2b. Strict equivalence deduplication (REV-004):
    // Normalize ONLY Unicode NFKC, casing, and whitespace so ALL punctuation (., ,, -, +, /, %, :) is preserved!
    const normalizeExact = (s: string) => s.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    const NEGATION_RE = /(?:不|没|非|无|否|\bno\b|\bnot\b|\bnever\b|\bdon't\b|\bdoesn't\b)/i;

    const remaining = activeMemories.filter((m) => !supersededIds.has(m.id));
    for (let i = 0; i < remaining.length; i++) {
      const a = remaining[i]!;
      if (supersededIds.has(a.id) || a.reviewStatus === 'pending_confirmation' || a.reviewStatus === 'rejected') continue;
      for (let j = i + 1; j < remaining.length; j++) {
        const b = remaining[j]!;
        if (
          supersededIds.has(b.id) ||
          b.reviewStatus === 'pending_confirmation' ||
          b.reviewStatus === 'rejected' ||
          a.category !== b.category ||
          a.canonicalKey !== b.canonicalKey ||
          a.validFrom !== b.validFrom ||
          a.validUntil !== b.validUntil
        ) {
          continue;
        }
        const negMismatch = NEGATION_RE.test(a.content) !== NEGATION_RE.test(b.content);
        if (negMismatch) continue;

        const exactEquivalent = normalizeExact(a.content) === normalizeExact(b.content);
        if (exactEquivalent) {
          // Keep higher-confidence (tie-break: newer updatedAt) record
          const dropTarget =
            a.confidence > b.confidence || (a.confidence === b.confidence && a.updatedAt >= b.updatedAt) ? b : a;
          supersededIds.add(dropTarget.id);
          counts.duplicatesMerged = (counts.duplicatesMerged ?? 0) + 1;
          if (!dryRun) {
            await updateMemory(db, env, auth, dropTarget.id, {
              expectedVersion: dropTarget.version,
              status: 'superseded',
            });
          }
          if (dropTarget.id === a.id) break;
        } else if (lexicalJaccardSimilarity(a.content, b.content) >= 0.9) {
          // Near-duplicate with potential semantic difference: surface for owner review rather than silent drop
          counts.conflictsFlagged = (counts.conflictsFlagged ?? 0) + 1;
        }
      }
    }

    // 2c. Mild importance reinforcement from high access frequency
    const eligibleSources = remaining.filter(m =>
      !supersededIds.has(m.id) &&
      (m.reviewStatus === 'confirmed' || m.reviewStatus === 'unreviewed') &&
      (m.validFrom === null || m.validFrom <= now) &&
      (m.validUntil === null || m.validUntil >= now)
    );
    for (const mem of eligibleSources) {
      if (mem.accessCount >= 5 && mem.importance < 0.92) {
        const nextImp = Number(Math.min(0.95, mem.importance + 0.04).toFixed(3));
        counts.importanceAdjusted = (counts.importanceAdjusted ?? 0) + 1;
        if (!dryRun) {
          await updateMemory(db, env, auth, mem.id, {
            expectedVersion: mem.version,
            importance: nextImp,
          });
        }
      }
    }

    // 3. Long-term pattern abstraction (strictly as model_inference + pending_confirmation)
    const byCategory = new Map<string, typeof remaining>();
    for (const mem of eligibleSources) {
      if (mem.epistemicType === 'model_inference') continue;
      const list = byCategory.get(mem.category) ?? [];
      list.push(mem);
      byCategory.set(mem.category, list);
    }

    for (const [cat, items] of byCategory.entries()) {
      if (items.length < 3) continue;
      const existingPattern = remaining.some(
        (m) =>
          m.epistemicType === 'model_inference' &&
          m.category === 'personality_pattern' &&
          m.content.includes(`[pattern:${cat}]`),
      );
      if (existingPattern) continue;

      counts.patternsProposed = (counts.patternsProposed ?? 0) + 1;
      if (!dryRun) {
        const highlights = items
          .slice(0, 3)
          .map((i) => i.content.slice(0, 60))
          .join('；');
        await createMemory(db, env, auth, {
          content: `[pattern:${cat}] 周期性巩固观察到用户在「${cat}」领域有持续关注：${highlights}`,
          category: 'personality_pattern',
          epistemicType: 'model_inference',
          reviewStatus: 'pending_confirmation',
          confidence: 0.55,
          importance: 0.65,
        });
      }
    }

    // 4. Flush pending remote vector outbox jobs
    if (!dryRun) {
      const flushed = await flushVectorOutbox(db, env, 30);
      counts.outboxFlushed = flushed.processed;
    }

    const finishedAt = Date.now();
    const durationMs = finishedAt - startedAt;

    if (!dryRun) {
      await db
        .prepare(
          `UPDATE consolidation_runs
           SET finished_at = ?, status = 'completed', counts_json = ?, duration_ms = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(finishedAt, JSON.stringify(counts), durationMs, auth.userId, runId)
        .run();

      await writeAuditLog(db, {
        userId: auth.userId,
        actorType: auth.actorType,
        actorId: auth.actorId,
        action: 'memory.consolidated',
        severity: 'info',
        resourceType: 'consolidation_run',
        resourceId: runId,
        detail: counts,
      });
    }

    const run: ConsolidationRunRecord = {
      id: runId,
      userId: auth.userId,
      startedAt,
      finishedAt,
      status: 'completed',
      counts,
      durationMs,
    };

    return { run, details: { dryRun, counts } };
  } catch (err) {
    const finishedAt = Date.now();
    if (!dryRun) {
      await db
        .prepare(
          `UPDATE consolidation_runs SET finished_at = ?, status = 'failed', duration_ms = ?
           WHERE user_id = ? AND id = ?`,
        )
        .bind(finishedAt, finishedAt - startedAt, auth.userId, runId)
        .run();
    }
    throw err;
  }
}

export async function listConsolidationRuns(
  db: D1Database,
  userId: string,
  limit = 30,
): Promise<ConsolidationRunRecord[]> {
  const { results } = await db
    .prepare(
      `SELECT id, user_id, started_at, finished_at, status, counts_json, duration_ms
       FROM consolidation_runs
       WHERE user_id = ?
       ORDER BY started_at DESC
       LIMIT ?`,
    )
    .bind(userId, Math.max(1, Math.min(100, limit)))
    .all<{
      id: string;
      user_id: string;
      started_at: number;
      finished_at: number | null;
      status: ConsolidationRunRecord['status'];
      counts_json: string;
      duration_ms: number | null;
    }>();

  return results.map((r) => ({
    id: r.id,
    userId: r.user_id,
    startedAt: r.started_at,
    finishedAt: r.finished_at,
    status: r.status,
    counts: JSON.parse(r.counts_json) as Record<string, number>,
    durationMs: r.duration_ms,
  }));
}
