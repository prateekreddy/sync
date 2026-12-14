import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { authenticate, issueToken, type Actor } from '../src/auth.js';
import { createPool } from '../src/db.js';
import { GatewayError } from '../src/errors.js';
import { claim } from '../src/lease.js';
import { ModeGuard, splitNotes, withNotes } from '../src/modes.js';
import { PlaneClient, type State } from '../src/plane.js';
import { setProjectMode } from '../src/projectmode.js';
import { reconcileAll } from '../src/reconcile.js';
import { reviewAll } from '../src/review.js';
import { registerRoutes } from '../src/routes.js';
import { checkToolCall, writeOfTool } from '../src/toolpolicy.js';
import { callTool } from '../src/tools.js';

/**
 * Projects kept by hand: agents may comment, change state (never to Cancelled)
 * and keep a notes block — nothing else, from any path.
 *
 * Most of these go through a REAL PlaneClient with `fetch` stubbed, because the
 * check lives inside the client's write methods and a fake client that replaces
 * those methods would test nothing. "Nothing was sent" is asserted on the wire.
 */
const pool = createPool(
  process.env.GATEWAY_DATABASE_URL ?? 'postgres://agent_gw:agent_gw_dev@localhost:15432/gateway',
);

const KEPT = randomUUID(); // annotate
const OPEN = randomUUID(); // full
const KEPT_ITEM = randomUUID();
const OPEN_ITEM = randomUUID();

const STATES: State[] = [
  { id: randomUUID(), name: 'Todo', group: 'unstarted', default: true },
  { id: randomUUID(), name: 'In Progress', group: 'started', default: false },
  { id: randomUUID(), name: 'Done', group: 'completed', default: false },
  { id: randomUUID(), name: 'Cancelled', group: 'cancelled', default: false },
];
const [TODO, STARTED, DONE, CANCELLED] = STATES.map((s) => s.id) as [string, string, string, string];

interface Sent {
  method: string;
  path: string;
  body?: Record<string, unknown>;
}
let sent: Sent[] = [];
let descriptions: Record<string, string> = {};
let failReads = false;

const ITEMS: Record<string, string[]> = { [KEPT]: [KEPT_ITEM], [OPEN]: [OPEN_ITEM] };

function stubFetch() {
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname.replace(/^\/api\/v1\/workspaces\/ws/, '');
    const method = init?.method ?? 'GET';
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    sent.push({ method, path, ...(body ? { body } : {}) });
    const json = (status: number, b: unknown) =>
      new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

    if (method === 'GET' && /^\/projects\/[^/]+\/states\/$/.test(path)) {
      return json(200, { results: STATES, next_page_results: false });
    }
    const one = path.match(/^\/projects\/([^/]+)\/work-items\/([^/]+)\/$/);
    if (method === 'GET' && one) {
      if (failReads) return json(503, {});
      const [, p, id] = one as unknown as [string, string, string];
      if (!ITEMS[p]?.includes(id)) return json(404, { error: 'not found' });
      return json(200, {
        id,
        sequence_id: 7,
        name: 'kept by hand',
        description_html: descriptions[id] ?? '<p>Written by a person.</p>',
        state: TODO,
        labels: [],
        parent: null,
      });
    }
    if (method === 'GET' && path === '/projects/') {
      return json(200, {
        results: [
          { id: KEPT, identifier: 'KEPT', name: 'kept' },
          { id: OPEN, identifier: 'OPEN', name: 'open' },
        ],
        next_page_results: false,
      });
    }
    if (method !== 'GET') return json(200, { id: randomUUID(), sequence_id: 1, ...(body ?? {}) });
    return json(404, {});
  });
}

const writes = () => sent.filter((s) => s.method !== 'GET');

function guardedPlane(): PlaneClient {
  const plane = new PlaneClient('http://plane.invalid', 'k', 'ws', 0);
  const guard = new ModeGuard(pool, plane);
  return plane.guardWith((w) => guard.check(w));
}

const refusedForMode = async (p: Promise<unknown>) => {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(GatewayError);
  expect((err as GatewayError).code).toBe('FORBIDDEN');
  expect((err as GatewayError).detail['mode']).toBe('annotate');
};

beforeEach(async () => {
  sent = [];
  descriptions = {};
  failReads = false;
  stubFetch();
  await pool.query(
    `insert into project_mode (project_id, mode) values ($1, 'annotate')
     on conflict (project_id) do update set mode = 'annotate'`,
    [KEPT],
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

afterAll(async () => {
  await pool.query('delete from project_mode where project_id = any($1::uuid[])', [[KEPT, OPEN]]);
  await pool.query("delete from lease where holder like 'agent:t-annot-%'");
  await pool.query("delete from agent_token where name like 't-annot-%'");
  await pool.end();
});

describe('every gateway write to Plane asks what the project permits', () => {
  it('lets a comment, a state change and notes through', async () => {
    const plane = guardedPlane();
    await plane.comment(KEPT, KEPT_ITEM, '<p>found it</p>');
    await plane.updateWorkItem(KEPT, KEPT_ITEM, { state: DONE });
    await plane.writeNotes(KEPT, KEPT_ITEM, '<p>x</p><hr><h3>Agent notes</h3><p>y</p>');
    expect(writes()).toHaveLength(3);
  });

  it('refuses everything that adds to the board, and sends nothing', async () => {
    const plane = guardedPlane();
    await refusedForMode(plane.createWorkItem(KEPT, { name: 'new' }));
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { assignees: [randomUUID()] }));
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { labels: [randomUUID()] }));
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { description_html: '<p>gone</p>' }));
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { name: 'renamed' }));
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { state: STARTED, priority: 'high' }));
    await refusedForMode(plane.relate(KEPT, KEPT_ITEM, 'blocked_by', [OPEN_ITEM]));
    await refusedForMode(plane.addToModule(KEPT, randomUUID(), [KEPT_ITEM]));
    await refusedForMode(plane.createLabel(KEPT, 'needs-human'));
    await refusedForMode(plane.decideIntake(KEPT, KEPT_ITEM, { status: 1 }));
    expect(writes()).toEqual([]);
  });

  it('refuses a move to Cancelled, and only that state', async () => {
    const plane = guardedPlane();
    await refusedForMode(plane.updateWorkItem(KEPT, KEPT_ITEM, { state: CANCELLED }));
    for (const s of [TODO, STARTED, DONE]) await plane.updateWorkItem(KEPT, KEPT_ITEM, { state: s });
    expect(writes()).toHaveLength(3);
  });

  it('refuses a state it cannot place, after asking Plane again', async () => {
    const plane = guardedPlane();
    const err = await plane.updateWorkItem(KEPT, KEPT_ITEM, { state: randomUUID() }).catch((e) => e);
    expect((err as GatewayError).code).toBe('INVALID');
    // Once from the cache's first fill, once fresh: a state a person just added
    // is not refused on a minute-old list.
    expect(sent.filter((s) => s.path.endsWith('/states/'))).toHaveLength(2);
    expect(writes()).toEqual([]);
  });

  it('applies to every scoped view of the client, not just the root', async () => {
    const plane = guardedPlane().as('agent-token');
    await refusedForMode(plane.createWorkItem(KEPT, { name: 'new' }));
    expect(writes()).toEqual([]);
  });

  it('refuses a write in an open project that reaches an item in a kept one', async () => {
    const plane = guardedPlane();
    await refusedForMode(plane.relate(OPEN, OPEN_ITEM, 'relates_to', [KEPT_ITEM]));
    await refusedForMode(plane.addToModule(OPEN, randomUUID(), [KEPT_ITEM]));
    await refusedForMode(plane.createWorkItem(OPEN, { name: 'child', parent: KEPT_ITEM }));
    await refusedForMode(plane.updateWorkItem(OPEN, OPEN_ITEM, { parent: KEPT_ITEM }));
    expect(writes()).toEqual([]);
    // And one that does not reach it is untouched.
    await plane.relate(OPEN, OPEN_ITEM, 'relates_to', [randomUUID()]);
    expect(writes()).toHaveLength(1);
  });

  it('fails closed when it cannot tell where a target lives', async () => {
    const plane = guardedPlane();
    failReads = true;
    const err = await plane.relate(OPEN, OPEN_ITEM, 'relates_to', [randomUUID()]).catch((e) => e);
    expect((err as GatewayError).code).toBe('UPSTREAM');
    expect(writes()).toEqual([]);
  });

  it('leaves an install with no kept project alone, at one query a write', async () => {
    await pool.query('delete from project_mode where project_id = $1', [KEPT]);
    const plane = guardedPlane();
    await plane.createWorkItem(KEPT, { name: 'fine now' });
    await plane.relate(OPEN, OPEN_ITEM, 'relates_to', [KEPT_ITEM]);
    // No membership lookups: nothing is restricted, so nothing is asked.
    expect(sent.filter((s) => s.method === 'GET')).toEqual([]);
  });

  it('does not create a review state in a kept project', async () => {
    const plane = guardedPlane();
    expect(await plane.reviewState(KEPT)).toBeUndefined();
    expect(writes()).toEqual([]);
  });
});

describe("Plane's own tools ask the same question", () => {
  const actor = {
    holder: 'agent:t-annot-policy',
    capabilities: ['destructive'],
    planeToken: 'pt',
  } as unknown as Actor;
  const check = (name: string, args: Record<string, unknown>, projectId: string | null) =>
    checkToolCall({ pool, actor, plane: guardedPlane(), projectId }, name, args);

  it('allows reads, comments and a lease-free state change', async () => {
    await check('list_project_issues', { project_id: KEPT }, KEPT);
    await check('add_issue_comment', { project_id: KEPT, issue_id: KEPT_ITEM, comment_html: 'x' }, KEPT);
    await check('update_issue', { project_id: KEPT, issue_id: KEPT_ITEM, issue_data: { state: DONE } }, KEPT);
  });

  it('refuses the state change when the item is not in the project named', async () => {
    // The lease-free allowance is the project's, so an item from an open project
    // addressed through a kept one must not get it.
    const err = await check(
      'update_issue',
      { project_id: KEPT, issue_id: OPEN_ITEM, issue_data: { state: DONE } },
      KEPT,
    ).catch((e) => e);
    expect((err as GatewayError).code).toBe('NOT_FOUND');
  });

  it('refuses everything else, the destructive capability notwithstanding', async () => {
    const refused: Array<[string, Record<string, unknown>]> = [
      ['create_issue', { project_id: KEPT, issue_data: { name: 'n', description_html: 'd' } }],
      ['update_issue', { project_id: KEPT, issue_id: KEPT_ITEM, issue_data: { state: DONE, assignees: [] } }],
      ['update_issue', { project_id: KEPT, issue_id: KEPT_ITEM, issue_data: { description_html: 'x' } }],
      ['update_issue', { project_id: KEPT, issue_id: KEPT_ITEM, issue_data: { state: CANCELLED } }],
      ['create_label', { project_id: KEPT, label_data: { name: 'x' } }],
      ['delete_state', { project_id: KEPT, state_id: TODO }],
      ['add_module_issues', { project_id: KEPT, module_id: randomUUID(), issues: [KEPT_ITEM] }],
      ['create_worklog', { project_id: KEPT, issue_id: KEPT_ITEM }],
      ['a_tool_plane_adds_next_year', { project_id: KEPT }],
    ];
    for (const [name, args] of refused) await refusedForMode(check(name, args, KEPT));
  });

  it('refuses adding a kept item to an open project’s cycle', async () => {
    await refusedForMode(
      check('add_cycle_issues', { project_id: OPEN, cycle_id: randomUUID(), issues: [KEPT_ITEM] }, OPEN),
    );
  });

  it('still asks for the lease in an open project', async () => {
    const err = await check(
      'update_issue',
      { project_id: OPEN, issue_id: OPEN_ITEM, issue_data: { state: DONE } },
      OPEN,
    ).catch((e) => e);
    expect((err as GatewayError).code).toBe('NOT_HOLDER');
  });

  it('classifies every tool the gateway groups, so none is an accident', async () => {
    const { PLANE_GROUPS } = await import('../src/planegroups.js');
    const all = PLANE_GROUPS.flatMap((g) => Object.values(g.actions));
    expect(all.length).toBeGreaterThanOrEqual(40);
    for (const name of all) {
      const w = writeOfTool(name, { project_id: KEPT, issue_data: {} }, KEPT);
      // Every write tool is either named or lands on a refused effect.
      if (w) expect(w.effects.length).toBeGreaterThan(0);
    }
  });
});

describe('leases', () => {
  it('cannot be taken in a kept project, even past the route', async () => {
    const lease = await claim(pool, {
      workItemId: randomUUID(),
      projectId: KEPT,
      holder: 'agent:t-annot-lease',
      ttlSeconds: 60,
    });
    expect(lease).toBeNull();
  });
});

describe('switching a project to annotate', () => {
  it('refuses while work is held there, and says what', async () => {
    const project = randomUUID();
    const item = randomUUID();
    await claim(pool, { workItemId: item, projectId: project, holder: 'agent:t-annot-sw', ttlSeconds: 600 });
    const out = await setProjectMode(pool, { projectId: project, mode: 'annotate' });
    expect(out).toMatch(/^refused/);
    expect(out).toContain(item);
    const { rows } = await pool.query('select 1 from project_mode where project_id = $1', [project]);
    expect(rows).toHaveLength(0);
  });

  it('with force, ends the lease, queues putting the item back, and switches once it lands', async () => {
    const project = randomUUID();
    const item = randomUUID();
    await claim(pool, { workItemId: item, projectId: project, holder: 'agent:t-annot-sw', ttlSeconds: 600 });

    // Stands in for the gateway's drain: clear the queued write once it appears.
    const drain = (async () => {
      for (let i = 0; i < 50; i++) {
        const { rows } = await pool.query<{ pending_mirror: { kind: string; reason: string } | null }>(
          'select pending_mirror from lease where work_item_id = $1',
          [item],
        );
        const owed = rows[0]?.pending_mirror;
        if (owed) {
          expect(owed.kind).toBe('return');
          expect(owed.reason).toMatch(/kept by hand/);
          await pool.query('update lease set pending_mirror = null where work_item_id = $1', [item]);
          return;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
    })();

    const out = await setProjectMode(pool, {
      projectId: project,
      mode: 'annotate',
      force: true,
      pollMs: 20,
      waitMs: 5_000,
    });
    await drain;
    expect(out).toMatch(/^switched/);
    const { rows } = await pool.query<{ state: string }>('select state from lease where work_item_id = $1', [item]);
    expect(rows[0]?.state).toBe('revoked');
    await pool.query('delete from project_mode where project_id = $1', [project]);
  });

  it('does not switch when the gateway never puts the item back', async () => {
    const project = randomUUID();
    await claim(pool, { workItemId: randomUUID(), projectId: project, holder: 'agent:t-annot-sw', ttlSeconds: 600 });
    const out = await setProjectMode(pool, {
      projectId: project,
      mode: 'annotate',
      force: true,
      pollMs: 10,
      waitMs: 50,
    });
    expect(out).toMatch(/^not switched/);
    const { rows } = await pool.query('select 1 from project_mode where project_id = $1', [project]);
    expect(rows).toHaveLength(0);
  });
});

describe('the background sweeps leave kept projects alone', () => {
  it('neither reviews nor reconciles one', async () => {
    const plane = guardedPlane();
    const restricted = new Set([KEPT]);
    const reviewed = await reviewAll(plane, undefined, undefined, restricted).catch(() => []);
    expect(reviewed.map((r) => r.projectId)).not.toContain(KEPT);
    const reconciled = await reconcileAll(plane, pool, { restricted });
    expect(reconciled.map((r) => r.projectId)).not.toContain(KEPT);
    expect(sent.some((s) => s.path.includes(KEPT))).toBe(false);
  });
});

describe('the notes block', () => {
  it('keeps the human text byte for byte and grows one block', () => {
    const human = '<p>Written by a <em>person</em>.</p><ul><li>one</li></ul>';
    const once = withNotes(human, '<p>a</p>', false);
    const twice = withNotes(once, '<p>b</p>', false);
    expect(twice.startsWith(human)).toBe(true);
    expect(twice.match(/Agent notes/g)).toHaveLength(1);
    expect(splitNotes(twice).notes).toBe('<p>a</p><p>b</p>');
    expect(splitNotes(withNotes(twice, '<p>c</p>', true)).notes).toBe('<p>c</p>');
  });

  it('survives the editor adding attributes, and appends anew when the heading is gone', () => {
    const resaved = '<p>x</p><hr class="divider"><h3 class="editor-heading">Agent notes</h3><p>a</p>';
    expect(splitNotes(resaved)).toEqual({ human: '<p>x</p>', notes: '<p>a</p>' });
    const headingDeleted = '<p>x</p><p>a</p>';
    expect(withNotes(headingDeleted, '<p>b</p>', false)).toBe(
      '<p>x</p><p>a</p><hr><h3>Agent notes</h3><p>b</p>',
    );
  });
});

describe('through the gateway', () => {
  async function harness() {
    const plane = guardedPlane();
    const app = Fastify();
    registerRoutes(app, {
      pool,
      plane,
      allowAgentClose: true,
      evidencePolicy: 'warn',
      planeMcp: null,
      planeBaseUrl: 'http://plane.invalid',
      workspaceSlug: 'ws',
      github: null,
      allowMinting: false,
      mintRatePerMinute: 10,
    });
    await app.ready();
    const name = `t-annot-${randomUUID().slice(0, 8)}`;
    const { token } = await issueToken(pool, { name, principal: 'human:t@example.com' });
    const actor = await authenticate(pool, `Bearer ${token}`);
    const call = (tool: string, args: Record<string, unknown>) =>
      callTool({ app, pool, plane: null, rest: plane }, actor, `Bearer ${token}`, tool, args);
    return { app, call };
  }

  it('refuses the operations that shape the board, with the reason', async () => {
    const { app, call } = await harness();
    for (const [tool, args] of [
      ['capture', { projectId: KEPT, title: 'a new thing', body: 'details of the thing' }],
      ['next', { projectId: KEPT }],
      ['claim', { projectId: KEPT, workItemId: KEPT_ITEM }],
      ['link', { projectId: KEPT, workItemId: KEPT_ITEM, targets: [OPEN_ITEM], relation: 'relates_to' }],
    ] as const) {
      const res = (await call(tool, args)) as { isError?: boolean; content: Array<{ text: string }> };
      expect(res.isError, tool).toBe(true);
      expect(res.content[0]!.text, tool).toMatch(/kept by hand/);
    }
    expect(writes()).toEqual([]);
    await app.close();
  });

  it('refuses a link from an open project to a kept item', async () => {
    const { app, call } = await harness();
    const res = (await call('link', {
      projectId: OPEN,
      workItemId: OPEN_ITEM,
      targets: [KEPT_ITEM],
      relation: 'relates_to',
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/KEPT|kept by hand/);
    expect(writes()).toEqual([]);
    await app.close();
  });

  it('writes notes, leaving the description above them alone', async () => {
    const { app, call } = await harness();
    descriptions[KEPT_ITEM] = '<p>Written by a person.</p>';
    const res = (await call('notes', {
      projectId: KEPT,
      workItemId: KEPT_ITEM,
      text: 'Checked the export: the totals match.\n\nNothing left to do.',
    })) as { isError?: boolean; content: Array<{ text: string }> };
    expect(res.isError).toBeFalsy();
    const [w] = writes();
    expect(w?.method).toBe('PATCH');
    expect(Object.keys(w!.body!)).toEqual(['description_html']);
    const html = w!.body!['description_html'] as string;
    expect(html.startsWith('<p>Written by a person.</p><hr><h3>Agent notes</h3>')).toBe(true);
    expect(html).toContain('<p>Checked the export: the totals match.</p><p>Nothing left to do.</p>');
    await app.close();
  });
});
