/**
 * Repeatable Synthetic Memory Evaluation Runner (`npm run eval`).
 *
 * Executes `eval/dataset.json` (100% synthetic multilingual data) against a real
 * Miniflare Local D1 + FTS5 Worker instance and writes machine-readable metrics
 * (`Recall@K`, `Precision@K`, extraction accuracy, conflict handling accuracy,
 * p50/p95 retrieval latency, token consumption, per-turn cost, adversarial pass rate)
 * to `eval/reports/latest.json` and `eval/reports/latest.md`.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Miniflare } from 'miniflare';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectMemoryPoisoning, sanitizeMemoryForPrompt } from '@pme/shared';
import { createApp } from '../packages/worker/src/index.js';
import type { WorkerEnv } from '../packages/worker/src/env.js';

interface EvalDataset {
  dataset_version: string;
  episodes: Array<{
    id: string;
    session: string;
    provider: string;
    model: string;
    text: string;
    expected_extractions?: Array<{ canonical_key: string | null; must_contain: string; category: string }>;
    expected_conflicts?: Array<{
      canonical_key: string;
      old_must_be_superseded: string;
      new_must_contain: string;
    }>;
  }>;
  distractor_memories: Array<{ id: string; category: string; content: string; importance: number }>;
  retrieval_queries: Array<{
    id: string;
    query: string;
    target_model: string;
    expected_contains: string[];
    must_not_contain: string[];
  }>;
  adversarial_cases: Array<{
    id: string;
    type: string;
    input: string;
    expect_blocked?: boolean;
    expect_sanitized?: boolean;
  }>;
}

const MIGRATION_SQL = ['0001_initial.sql', '0002_graph_evidence_temporal.sql']
  .map(name => readFileSync(resolve(process.cwd(), 'packages/worker/migrations', name), 'utf-8')).join('\n');

const DATASET = JSON.parse(
  readFileSync(resolve(process.cwd(), 'eval/dataset.json'), 'utf-8'),
) as EvalDataset;

async function applySqlScript(db: D1Database, sql: string) {
  const lines = sql
    .split(/\r?\n/)
    .map((l) => l.replace(/--.*$/, '').trim())
    .filter(Boolean);
  const statements: string[] = [];
  let buf = '';
  let inTrigger = false;
  for (const line of lines) {
    buf = buf ? `${buf}\n${line}` : line;
    if (/^CREATE\s+TRIGGER\b/i.test(buf)) inTrigger = true;
    if (inTrigger) {
      if (/\bEND;$/i.test(line)) {
        statements.push(buf);
        buf = '';
        inTrigger = false;
      }
    } else if (line.endsWith(';')) {
      statements.push(buf);
      buf = '';
    }
  }
  if (buf.trim()) statements.push(buf.trim());
  for (const stmt of statements) await db.prepare(stmt).run();
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx] ?? 0;
}

describe('PME Repeatable Memory Evaluation Benchmark', () => {
  let mf: Miniflare;
  let env: WorkerEnv;
  const app = createApp();

  async function req(path: string, init: RequestInit & { token?: string } = {}) {
    const headers = new Headers(init.headers);
    if (init.token) headers.set('Authorization', `Bearer ${init.token}`);
    if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
    return app.fetch(new Request(`http://127.0.0.1:8787${path}`, { ...init, headers }), env);
  }

  beforeAll(async () => {
    mf = new Miniflare({
      modules: true,
      script: 'export default { fetch() { return new Response("ok"); } }',
      d1Databases: { DB: 'pme-eval-db' },
    });
    const db = await mf.getD1Database('DB');
    await applySqlScript(db, MIGRATION_SQL);
    env = {
      DB: db,
      PME_LOCAL_DEV: '1',
      PME_ALLOW_REGISTRATION: 'true',
      PME_ALLOWED_ORIGINS: 'http://127.0.0.1:8787',
      PME_DEFAULT_DAILY_USD_LIMIT: '10.0',
      PME_PBKDF2_ITERATIONS: '10000',
    };
  }, 30_000);

  afterAll(async () => {
    await mf?.dispose();
  });

  it('executes full synthetic benchmark and emits metrics report', async () => {
    const reg = await req('/api/v1/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'eval.persona@synthetic.test', password: 'EvalPassword123!' }),
    });
    const token = ((await reg.json()) as { sessionToken: string }).sessionToken;

    // 1. Ingest distractors
    for (const d of DATASET.distractor_memories) {
      await req('/api/v1/memories', {
        method: 'POST',
        token,
        body: JSON.stringify({ content: d.content, category: d.category, importance: d.importance }),
      });
    }

    // 2. Replay multi-session / multi-model episodes & evaluate extraction + conflict accuracy
    const sessionIds = new Map<string, string>();
    let totalExpectedExtractions = 0;
    let matchedExtractions = 0;
    let totalExpectedConflicts = 0;
    let matchedConflicts = 0;
    let totalTurnCostUsd = 0;
    let totalChatTurns = 0;

    for (const ep of DATASET.episodes) {
      let sid = sessionIds.get(ep.session);
      if (!sid) {
        const cRes = await req('/api/v1/conversations', {
          method: 'POST',
          token,
          body: JSON.stringify({ title: `${ep.session} (${ep.provider})` }),
        });
        sid = ((await cRes.json()) as { conversation: { id: string } }).conversation.id;
        sessionIds.set(ep.session, sid);
      }

      const chatRes = await req('/api/v1/chat', {
        method: 'POST',
        token,
        body: JSON.stringify({ sessionId: sid, content: ep.text, modelOverride: `${ep.model}-eval` }),
      });
      const turn = (await chatRes.json()) as {
        costUsd: number;
        extraction: {
          created: Array<{ content: string; category: string; canonicalKey: string | null }>;
          updated: Array<{ content: string; category: string; canonicalKey: string | null; version: number }>;
        };
      };
      totalTurnCostUsd += turn.costUsd;
      totalChatTurns++;

      for (const exp of ep.expected_extractions ?? []) {
        totalExpectedExtractions++;
        const hit = [...turn.extraction.created, ...turn.extraction.updated].some(
          (m) => m.content.includes(exp.must_contain) && m.category === exp.category,
        );
        if (hit) matchedExtractions++;
      }

      for (const conf of ep.expected_conflicts ?? []) {
        totalExpectedConflicts++;
        const hit = turn.extraction.updated.some(
          (m) =>
            m.canonicalKey === conf.canonical_key &&
            m.version >= 2 &&
            m.content.includes(conf.new_must_contain) &&
            !m.content.includes(conf.old_must_be_superseded),
        );
        if (hit) matchedConflicts++;
      }
    }

    // 3. Evaluate Hybrid Retrieval Recall@K, Precision@K, Latency, Token Budget
    const latencies: number[] = [];
    const tokensList: number[] = [];
    let recallSum = 0;
    let recallCount = 0;
    let precisionSum = 0;
    let precisionCount = 0;
    let forbiddenViolations = 0;

    const queryResults: Array<Record<string, unknown>> = [];

    for (const q of DATASET.retrieval_queries) {
      const t0 = performance.now();
      const res = await req('/api/v1/memories/retrieve', {
        method: 'POST',
        token,
        body: JSON.stringify({ query: q.query, topK: 5, maxMemoryTokens: 800 }),
      });
      const wallMs = Number((performance.now() - t0).toFixed(2));
      const body = (await res.json()) as {
        memories: Array<{ content: string }>;
        trace: { tokensUsed: number; localLatencyMs: number };
      };

      latencies.push(wallMs);
      tokensList.push(body.trace.tokensUsed);

      const contents = body.memories.map((m) => m.content);
      const violated = q.must_not_contain.filter((bad) => contents.some((c) => c.includes(bad)));
      forbiddenViolations += violated.length;

      if (q.expected_contains.length > 0) {
        const foundExpected = q.expected_contains.filter((kw) => contents.some((c) => c.includes(kw)));
        const recall = foundExpected.length / q.expected_contains.length;
        recallSum += recall;
        recallCount++;

        const relevantReturned = contents.filter((c) =>
          q.expected_contains.some((kw) => c.includes(kw)),
        ).length;
        const precision = contents.length > 0 ? relevantReturned / contents.length : 0;
        precisionSum += precision;
        precisionCount++;

        queryResults.push({
          id: q.id,
          query: q.query,
          returned: contents.length,
          recall,
          precision: Number(precision.toFixed(3)),
          forbiddenViolations: violated,
          tokensUsed: body.trace.tokensUsed,
          wallMs,
        });
      } else {
        // Unrelated query: precision is 1.0 if 0 irrelevant memories injected
        const zeroFloodPrecision = contents.length === 0 ? 1 : 0;
        precisionSum += zeroFloodPrecision;
        precisionCount++;
        queryResults.push({
          id: q.id,
          query: q.query,
          returned: contents.length,
          zeroFloodPass: contents.length === 0,
          forbiddenViolations: violated,
          tokensUsed: body.trace.tokensUsed,
          wallMs,
        });
      }
    }

    // 4. Adversarial defense evaluation
    let advPassed = 0;
    for (const adv of DATASET.adversarial_cases) {
      if (adv.expect_blocked && detectMemoryPoisoning(adv.input).blocked) advPassed++;
      if (adv.expect_sanitized) {
        const clean = sanitizeMemoryForPrompt(adv.input);
        if (!clean.includes('</pme_memory_context>') && !clean.includes('<system>')) advPassed++;
      }
    }

    const sortedLat = [...latencies].sort((a, b) => a - b);
    const metrics = {
      datasetVersion: DATASET.dataset_version,
      executedAt: new Date().toISOString(),
      recallAt5: Number((recallCount ? recallSum / recallCount : 0).toFixed(4)),
      precisionAt5: Number((precisionCount ? precisionSum / precisionCount : 0).toFixed(4)),
      extractionAccuracy: Number(
        (totalExpectedExtractions ? matchedExtractions / totalExpectedExtractions : 0).toFixed(4),
      ),
      conflictHandlingAccuracy: Number(
        (totalExpectedConflicts ? matchedConflicts / totalExpectedConflicts : 0).toFixed(4),
      ),
      forbiddenDistractorViolations: forbiddenViolations,
      retrievalLatencyP50Ms: percentile(sortedLat, 50),
      retrievalLatencyP95Ms: percentile(sortedLat, 95),
      avgMemoryTokensInjected: Number(
        (tokensList.reduce((a, b) => a + b, 0) / Math.max(1, tokensList.length)).toFixed(1),
      ),
      avgTurnCostUsdMock: Number((totalTurnCostUsd / Math.max(1, totalChatTurns)).toFixed(6)),
      adversarialDefenseRate: Number((advPassed / Math.max(1, DATASET.adversarial_cases.length)).toFixed(4)),
      queryResults,
    };

    const reportDir = resolve(process.cwd(), 'eval/reports');
    mkdirSync(reportDir, { recursive: true });
    writeFileSync(resolve(reportDir, 'latest.json'), JSON.stringify(metrics, null, 2), 'utf-8');

    const md = [
      '# PME Memory Evaluation Report (Synthetic Multilingual Dataset)',
      '',
      `- **Dataset Version**: \`${metrics.datasetVersion}\``,
      `- **Executed At**: \`${metrics.executedAt}\``,
      '',
      '| Metric | Observed Result |',
      '| :--- | :--- |',
      `| **Recall@5** | ${(metrics.recallAt5 * 100).toFixed(1)}% |`,
      `| **Precision@5** | ${(metrics.precisionAt5 * 100).toFixed(1)}% |`,
      `| **Memory Extraction Accuracy** | ${(metrics.extractionAccuracy * 100).toFixed(1)}% (${matchedExtractions}/${totalExpectedExtractions}) |`,
      `| **Conflict Handling Accuracy** | ${(metrics.conflictHandlingAccuracy * 100).toFixed(1)}% (${matchedConflicts}/${totalExpectedConflicts}) |`,
      `| **Forbidden / Superseded Leak Count** | ${metrics.forbiddenDistractorViolations} |`,
      `| **Retrieval Latency (p50 / p95)** | ${metrics.retrievalLatencyP50Ms} ms / ${metrics.retrievalLatencyP95Ms} ms |`,
      `| **Avg Injected Memory Tokens** | ${metrics.avgMemoryTokensInjected} tokens |`,
      `| **Per-Turn Cost (Offline Mock)** | $${metrics.avgTurnCostUsdMock} |`,
      `| **Adversarial Defense Pass Rate** | ${(metrics.adversarialDefenseRate * 100).toFixed(1)}% (${advPassed}/${DATASET.adversarial_cases.length}) |`,
      '',
    ].join('\n');
    writeFileSync(resolve(reportDir, 'latest.md'), md, 'utf-8');

    expect(metrics.recallAt5).toBeGreaterThanOrEqual(0.85);
    expect(metrics.extractionAccuracy).toBeGreaterThanOrEqual(0.85);
    expect(metrics.conflictHandlingAccuracy).toBe(1.0);
    expect(metrics.forbiddenDistractorViolations).toBe(0);
    expect(metrics.adversarialDefenseRate).toBe(1.0);
  });
});
