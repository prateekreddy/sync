import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { issueToken } from '../src/auth.js';
import { forgetAccess } from '../src/access.js';
import { bucketOf } from '../src/board.js';
import { createPool } from '../src/db.js';
import { chooseEnding } from '../src/ending.js';
import { isReviewState, PlaneClient } from '../src/plane.js';
import type { State, WorkItem } from '../src/plane.js';
import { screen } from '../src/readiness.js';
import { classify } from '../src/reconcile.js';
import { registerRoutes } from '../src/routes.js';
import { NO_RELATIONS } from './relations.js';

/**
 * Finished, and waiting on a person.
 *
 * Reported from the board: "when I finish working on an issue but it is still
 * waiting for review, it resets to Todo with nobody assigned, so it looks like
 * nobody is working on it." There was nowhere else for it to go — a completion
 * either closed the item or returned it to the pool.
 *
 * Four things have to agree for the fix to hold, and each is asserted here
 * through the code that actually decides it: where the completion lands, that
 * a claim never lands in the review column, that the gate does not hand the
 * item out again, and that reconciliation does not "repair" it back to Todo.
 * The last one is the one that would have undone all the others, fifteen
 * minutes later and with nobody watching.
 */
const pool = createPool(
  process.env.GATEWAY_DATABASE_URL ?? 'postgres://agent_gw:agent_gw_dev@localhost:15432/gateway',
);

const PROJECT = randomUUID();
const ME = randomUUID();

const REVIEW: State = { id: 'review', name: 'In Review', group: 'started', default: false };
const STATES: State[] = [
  { id: 'backlog', name: 'Backlog', group: 'backlog', default: true },
  { id: 'todo', name: 'Todo', group: 'unstarted', default: false },
  // Listed BEFORE In Progress on purpose: the old stateByGroup took the first
  // state in the group, so on this board a claim would have landed in review.
  REVIEW,
  { id: 'started', name: 'In Progress', group: 'started', default: false },
  { id: 'done', name: 'Done', group: 'completed', default: false },
];

const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id,
  sequence_id: 7,
  project: PROJECT,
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

let updates: Array<{ id: string; body: Record<string, unknown> }> = [];
let comments: string[] = [];

/** A real PlaneClient with the network replaced, so stateByGroup and reviewState are the real ones. */
function fakePlane(items: WorkItem[], states: State[] = STATES): PlaneClient {
  const plane = Object.assign(new PlaneClient('http://plane.invalid', 'k', 'ws'), {
    as: () => plane,
    listProjects: async () => [{ id: PROJECT, identifier: 'SYNC', name: 'Project' }],
    identifierFor: () => 'SYNC',
    projectIdentifier: async () => 'SYNC',
    // No network: anything not stubbed below fails at once rather than walking
    // the retry ladder against a host that does not exist.
    request: async () => {
      throw new Error('no network in this test');
    },
    listWorkItems: async () => items,
    getWorkItem: async (_p: string, id: string) => items.find((i) => i.id === id),
    states: async () => states,
    labels: async () => [],
    labelNames: async () => new Map(),
    modules: async () => [],
    relations: async () => NO_RELATIONS,
    members: async () => [],
    me: async () => ({ id: ME, email: 'me@example.com' }),
    updateWorkItem: async (_p: string, id: string, body: Record<string, unknown>) => {
      updates.push({ id, body });
      return items.find((i) => i.id === id)!;
    },
    comment: async (_p: string, _id: string, html: string) => {
      comments.push(html);
      return {};
    },
    search: async () => [],
    relate: async () => ({}),
  }) as unknown as PlaneClient;
  return plane;
}

async function harness(items: WorkItem[], opts: { allowAgentClose?: boolean; states?: State[] } = {}) {
  const plane = fakePlane(items, opts.states);
  const app = Fastify();
  registerRoutes(app, {
    pool,
    plane,
    allowAgentClose: opts.allowAgentClose ?? true,
    evidencePolicy: 'warn',
    planeMcp: null,
    planeBaseUrl: 'http://plane.invalid',
    workspaceSlug: 'ws',
    github: null,
    allowMinting: false,
    mintRatePerMinute: 10,
  });
  await app.ready();

  process.env.GATEWAY_TOKEN_KEY ??= 'a'.repeat(64);
  const { token } = await issueToken(pool, {
    name: `t-rh-${randomUUID().slice(0, 8)}/worker`,
    principal: 'human:me@example.com',
    planeToken: 'plane_pat_test',
    planeUserId: ME,
  });
  const headers = { authorization: `Bearer ${token}`, 'x-sync-session': 's-review' };
  const post = (url: string, body: unknown) => app.inject({ method: 'POST', url, headers, body: body as object });
  return {
    claim: (workItemId: string) => post('/v1/claim', { projectId: PROJECT, workItemId }),
    complete: (body: unknown) => post('/v1/complete', body),
  };
}

/** The mirror is fired and not awaited by the route; wait for its writes to land. */
async function settled(workItemId: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const { rows } = await pool.query<{ ok: boolean }>(
      'select (mirrored and pending_mirror is null) as ok from lease where work_item_id = $1',
      [workItemId],
    );
    if (rows[0]?.ok) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('mirror never settled');
}

const lastWrite = (id: string) => [...updates].reverse().find((u) => u.id === id)?.body;

beforeEach(async () => {
  forgetAccess();
  updates = [];
  comments = [];
  await pool.query('truncate lease');
});

afterAll(async () => {
  await pool.query('truncate lease');
  await pool.end();
});

describe('which ending a completion gets', () => {
  const on = { allowAgentClose: true, autoReview: true };
  const open = [{ status: 'pending' as const, detail: 'o/r#4 is open, not merged yet' }];
  const merged = [{ status: 'landed' as const, detail: 'o/r#4 is merged' }];

  it('closes by default', () => {
    expect(chooseEnding({}, [], on).ending).toBe('done');
    expect(chooseEnding({ close: true }, merged, on).ending).toBe('done');
  });

  it('lands in review when the pull request it cites is still open', () => {
    const got = chooseEnding({}, open, on);
    expect(got.ending).toBe('review');
    expect(got.because).toContain('o/r#4');
  });

  it('does not, once anything cited has landed', () => {
    expect(chooseEnding({}, [...open, ...merged], on).ending).toBe('done');
  });

  it('reads the old close:false as review when a pull request is open, and as open otherwise', () => {
    // The reported bug, at its source: close:false was the only way to say "not
    // done yet", so "waiting on a reviewer" was said with it and went to Todo.
    expect(chooseEnding({ close: false }, open, on).ending).toBe('review');
    expect(chooseEnding({ close: false }, [], on).ending).toBe('open');
  });

  it('believes an explicit ending over the evidence', () => {
    expect(chooseEnding({ ending: 'done' }, open, on).ending).toBe('done');
    expect(chooseEnding({ ending: 'open' }, open, on).ending).toBe('open');
    expect(chooseEnding({ ending: 'review' }, merged, on).ending).toBe('review');
  });

  it('never returns work to the pool because agents may not close it', () => {
    // ALLOW_AGENT_CLOSE=false used to mean exactly that.
    const off = { allowAgentClose: false, autoReview: true };
    expect(chooseEnding({}, [], off).ending).toBe('review');
    expect(chooseEnding({ ending: 'done' }, merged, off).ending).toBe('review');
    expect(chooseEnding({ ending: 'open' }, [], off).ending).toBe('open');
  });

  it('can be made explicit-only', () => {
    expect(chooseEnding({}, open, { allowAgentClose: true, autoReview: false }).ending).toBe('done');
  });
});

describe('the review state', () => {
  it('is recognised by name, only in the started group', () => {
    expect(isReviewState(REVIEW)).toBe(true);
    expect(isReviewState({ name: 'Code review', group: 'started' })).toBe(true);
    expect(isReviewState({ name: 'In Progress', group: 'started' })).toBe(false);
    expect(isReviewState({ name: 'Reviewed', group: 'completed' })).toBe(false);
    expect(isReviewState({ name: 'Preview build', group: 'started' })).toBe(false);
  });

  it('is never where a claim lands, even when Plane lists it first', async () => {
    const plane = fakePlane([]);
    expect((await plane.stateByGroup(PROJECT, 'started'))?.id).toBe('started');
  });

  it('is created when the project has none', async () => {
    const states = STATES.filter((s) => s.id !== 'review');
    const posted: unknown[] = [];
    const plane = Object.assign(fakePlane([], states), {
      request: async (method: string, path: string, body: Record<string, unknown>) => {
        posted.push({ method, path, body });
        const made = { id: 'made', default: false, ...body } as unknown as State;
        states.push(made);
        return made;
      },
    }) as unknown as PlaneClient;

    const got = await plane.reviewState(PROJECT);
    expect(got?.id).toBe('made');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ method: 'POST', body: { name: 'In Review', group: 'started' } });
    // And found, not made again.
    expect((await plane.reviewState(PROJECT))?.id).toBe('made');
    expect(posted).toHaveLength(1);
  });
});

describe('completing work that is waiting for review', () => {
  it('moves it to the review state and leaves its author on it', async () => {
    const id = randomUUID();
    const h = await harness([item(id)]);
    const claimed = (await h.claim(id)).json();
    expect(lastWrite(id)).toEqual({ state: 'started', assignees: [ME] });

    updates = [];
    const res = await h.complete({
      workItemId: id,
      epoch: claimed.lease.epoch,
      outcome: 'Opened https://github.com/o/r/pull/4, tests pass',
      ending: 'review',
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ ending: 'review', closed: false });

    await settled(id);
    // The whole point: one write, to the review state, and nothing about
    // assignees — so the name the claim put there stays.
    expect(updates.filter((u) => u.id === id).map((u) => u.body)).toEqual([{ state: 'review' }]);
    expect(comments.join(' ')).toContain('waiting for review');
  });

  it('does the same for every completion when agents may not close', async () => {
    const id = randomUUID();
    const h = await harness([item(id)], { allowAgentClose: false });
    const claimed = (await h.claim(id)).json();

    updates = [];
    const res = await h.complete({ workItemId: id, epoch: claimed.lease.epoch, outcome: 'done, see src/a.ts' });
    expect(res.json()).toMatchObject({ ending: 'review', closed: false });

    await settled(id);
    expect(lastWrite(id)).toEqual({ state: 'review' });
  });

  it('leaves it in progress under its author when there is no review state to use', async () => {
    const id = randomUUID();
    const states = STATES.filter((s) => s.id !== 'review');
    const h = await harness([item(id)], { states });
    const claimed = (await h.claim(id)).json();

    updates = [];
    // The fake has no network, so creating the state fails — which is the case
    // under test: nothing to move to must not mean "back to Todo, unassigned".
    await h.complete({ workItemId: id, epoch: claimed.lease.epoch, outcome: 'done', ending: 'review' });
    await settled(id);
    expect(updates.filter((u) => u.id === id)).toEqual([]);
  });

  it('still returns an unfinished half to the pool when that is what was asked', async () => {
    const id = randomUUID();
    const h = await harness([item(id)]);
    const claimed = (await h.claim(id)).json();

    updates = [];
    await h.complete({ workItemId: id, epoch: claimed.lease.epoch, outcome: 'my half, see src/a.ts', ending: 'open' });
    await settled(id);
    expect(lastWrite(id)).toEqual({ state: 'todo', assignees: [] });
  });
});

describe('an item in review afterwards', () => {
  const groupOf = (id: string) => STATES.find((s) => s.id === id)?.group;
  const inReview = (i: Pick<WorkItem, 'state'>) => i.state === 'review';

  it('is not offered as work, and says why', () => {
    const reasons = screen(item('x', { state: 'review' }), 'started', new Map(), 0, true);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain('waiting for review');
  });

  it('is counted on its own, not as blocked', () => {
    const groups = new Map(STATES.map((s) => [s.id, s.group]));
    const it_ = item('x', { state: 'review' });
    expect(bucketOf(it_, groups, () => false, () => ['withheld'], inReview)).toBe('inReview');
    // Claimed back to address feedback: it is being worked, whatever column it is in.
    expect(bucketOf(it_, groups, () => true, () => ['withheld'], inReview)).toBe('held');
  });

  it('is not reconciled back to Todo', () => {
    // Ended lease, started-group state, our own assignee still on it: the exact
    // shape of `staleAssignee`, whose repair returns the item to the pool.
    const parked = { id: randomUUID(), assignees: [ME], state: 'review' };
    const lease = {
      work_item_id: parked.id,
      state: 'completed',
      holder: 'agent:t',
      live: false,
      owed: false,
      plane_user_id: ME,
    };
    expect(classify([parked], [lease], groupOf, inReview)).toEqual([]);

    // The same item left In Progress is still caught — the exemption is the
    // review state, not "anything a completed lease left behind".
    const stuck = { ...parked, state: 'started' };
    expect(classify([stuck], [lease], groupOf, inReview).map((d) => d.kind)).toEqual(['staleAssignee']);
  });

  it('is not reported as drift when a person parked it there by hand', () => {
    const byHand = { id: randomUUID(), assignees: [randomUUID()], state: 'review' };
    const unassigned = { id: randomUUID(), assignees: [], state: 'review' };
    expect(classify([byHand, unassigned], [], groupOf, inReview)).toEqual([]);
  });
});
