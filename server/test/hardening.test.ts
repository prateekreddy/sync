import { afterAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { findEvidence } from '../src/evidence.js';
import { checkOne } from '../src/ghcheck.js';
import { withItemLock } from '../src/itemlock.js';
import { NameBook, resolveIds } from '../src/names.js';
import { PlaneClient } from '../src/plane.js';
import type { State, WorkItem } from '../src/plane.js';
import { sameHolder } from '../src/query.js';
import { verifyClaimable } from '../src/readiness.js';
import { rolledGroup } from '../src/rollup.js';
import { NO_RELATIONS } from './relations.js';

/**
 * Defects found by reading rather than by failing — each one silent, each one
 * covered by tests that passed because they went round the broken part. One
 * regression apiece, through the code that was actually wrong.
 */
const URL =
  process.env.GATEWAY_DATABASE_URL ?? 'postgres://agent_gw:agent_gw_dev@localhost:15432/gateway';

const PROJECT = randomUUID();
const STATES: State[] = [
  { id: 'todo', name: 'Todo', group: 'unstarted', default: true },
  { id: 'started', name: 'In Progress', group: 'started', default: false },
  { id: 'done', name: 'Done', group: 'completed', default: false },
];

const item = (over: Partial<WorkItem> = {}): WorkItem => ({
  id: randomUUID(),
  sequence_id: 42,
  name: 'an item',
  description_html: '<p>enough to act on</p>',
  state: 'todo',
  priority: 'medium',
  assignees: [],
  labels: [],
  parent: null,
  is_draft: false,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  ...over,
});

function fakePlane(items: WorkItem[]): PlaneClient {
  return Object.assign(new PlaneClient('http://plane.invalid', 'k', 'ws'), {
    identifierFor: () => 'SYNC',
    projectIdentifier: async () => 'SYNC',
    listWorkItems: async () => items,
    itemSequences: async () => new Map(items.map((i) => [i.id, i.sequence_id])),
    getWorkItem: async (_p: string, id: string) => items.find((i) => i.id === id),
    states: async () => STATES,
    labels: async () => [{ id: 'l-human', name: 'needs-human' }],
    members: async () => [],
    relations: async () => NO_RELATIONS,
  }) as unknown as PlaneClient;
}

const pool = new pg.Pool({ connectionString: URL, max: 4 });
afterAll(async () => {
  await pool.end();
});

describe('the item lock cannot starve the pool it runs on', () => {
  it('completes more concurrent writers than the pool has connections', async () => {
    // Each writer holds its lock while it queries the SAME pool, which is what a
    // mirror write does. On one shared pool of four, four writers took every
    // connection and each then waited forever for a fifth.
    const writers = Array.from({ length: 12 }, () =>
      withItemLock(pool, randomUUID(), async () => {
        await pool.query('select pg_sleep(0.05)');
        await pool.query('select 1');
      }),
    );
    await expect(Promise.all(writers)).resolves.toHaveLength(12);
  }, 15_000);
});

describe('readable ids', () => {
  it('refuses one from another project instead of reading it as this one', async () => {
    const mine = item();
    const book = new NameBook(fakePlane([mine]));
    await expect(resolveIds(book, { workItemId: 'OPS-42' }, PROJECT)).rejects.toThrow(/another project/);
    // The same number under this project's own prefix, or none, still resolves.
    for (const spelling of ['SYNC-42', '#42', '42']) {
      expect((await resolveIds(book, { workItemId: spelling }, PROJECT))['workItemId']).toBe(mine.id);
    }
  });

  it('leaves label names alone when told the tool reads them itself', async () => {
    const book = new NameBook(fakePlane([]));
    const args = { labels: ['a-label-that-does-not-exist-yet'] };
    await expect(resolveIds(book, args, PROJECT)).rejects.toThrow();
    expect(await resolveIds(book, args, PROJECT, new Set(['label'] as const))).toEqual(args);
  });
});

describe('claiming by id', () => {
  it('applies the gate a listing would have', async () => {
    // `why` said "labelled needs-human"; `claim` by id handed the item over.
    const flagged = item({ labels: ['l-human'] });
    const blank = item({ description_html: '' });
    const closed = item({ state: 'done' });
    const plane = fakePlane([flagged, blank, closed]);
    const opts = { pool, viewer: null };

    expect((await verifyClaimable(plane, PROJECT, flagged.id, opts)).join(' ')).toContain('needs-human');
    expect((await verifyClaimable(plane, PROJECT, blank.id, opts)).join(' ')).toContain('no description');
    expect((await verifyClaimable(plane, PROJECT, closed.id, opts)).join(' ')).toContain('already closed');
  });

  it('still lets work that is not in the pool be picked back up', async () => {
    const stranded = item({ state: 'started' });
    expect(await verifyClaimable(fakePlane([stranded]), PROJECT, stranded.id, { pool, viewer: null })).toEqual([]);
  });
});

describe('evidence', () => {
  it('does not read a long number as a commit', () => {
    const found = findEvidence('processed 1500000 rows on 20260810, fixed in 3f7a891');
    expect(found.filter((e) => e.kind === 'commit').map((e) => e.value)).toEqual(['3f7a891']);
  });

  it('does not let a query string turn a pull request URL into the repository', async () => {
    const asked: string[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return new Response('{}', { status: 200 });
    }) as typeof fetch;
    try {
      const check = await checkOne(
        { apiBase: 'https://api.github.invalid', token: 't' },
        { kind: 'url', value: 'https://github.com/torvalds/linux?/pull/999999' },
      );
      expect(check.status).toBe('unchecked');
      expect(asked).toEqual([]);
    } finally {
      globalThis.fetch = real;
    }
  });
});

describe('small rules', () => {
  it('matches a holder by the name people actually type', () => {
    expect(sameHolder('agent:dev2/worker-1', 'agent:dev2/worker-1')).toBe(true);
    expect(sameHolder('agent:dev2/worker-1', 'dev2/worker-1')).toBe(true);
    expect(sameHolder('agent:dev2/worker-1', 'worker-1')).toBe(true);
    expect(sameHolder('agent:dev2/worker-1', 'worker-2')).toBe(false);
    expect(sameHolder(undefined, 'worker-1')).toBe(false);
  });

  it('calls a container underway once some of it is finished', () => {
    expect(rolledGroup('backlog', ['completed', 'backlog'])).toBe('started');
    expect(rolledGroup('backlog', ['backlog', 'unstarted'])).toBeNull();
    expect(rolledGroup('started', ['completed', 'completed'])).toBe('completed');
  });
});
