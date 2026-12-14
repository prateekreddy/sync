import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { authenticate, issueToken } from '../src/auth.js';
import { forgetAccess } from '../src/access.js';
import { createPool } from '../src/db.js';
import { undecided } from '../src/intake.js';
import { INTAKE_STATUS, PlaneClient } from '../src/plane.js';
import type { IntakeItem } from '../src/plane.js';
import { registerRoutes } from '../src/routes.js';
import { callTool } from '../src/tools.js';

/**
 * Intake, through the routes and the tool layer.
 *
 * Nothing was built behind `non-devs ──▶ Plane Intake`, and a submission is in
 * a state Plane hides from every listing the gateway reads — so the failure was
 * silent by construction. These go through the real routes for that reason: the
 * two things worth proving are that a waiting request is visible at all, and
 * that the one decision reserved for a person cannot be made without one.
 */
const pool = createPool(
  process.env.GATEWAY_DATABASE_URL ?? 'postgres://agent_gw:agent_gw_dev@localhost:15432/gateway',
);

const PROJECT = randomUUID();
const ME = randomUUID();

const row = (status: number, over: Partial<IntakeItem> = {}): IntakeItem => {
  const id = randomUUID();
  return {
    id: randomUUID(),
    status,
    issue: id,
    issue_detail: {
      id,
      name: 'The export button does nothing',
      description_html: '<p>Clicked it <b>twice</b>.</p>',
      priority: 'none',
      sequence_id: 12,
      created_at: '2026-03-01T00:00:00Z',
    },
    ...over,
  };
};

let queue: IntakeItem[] = [];
let enabled = true;
let decisions: Array<{ id: string; body: Record<string, unknown> }> = [];
let updates: Array<{ id: string; body: Record<string, unknown> }> = [];
let comments: string[] = [];

async function harness(ask?: 'approved' | 'refused') {
  const plane = Object.assign(new PlaneClient('http://plane.invalid', 'k', 'ws'), {
    as: () => plane,
    listProjects: async () => [{ id: PROJECT, identifier: 'SYNC', name: 'Project' }],
    identifierFor: () => 'SYNC',
    intakeEnabled: async () => enabled,
    listIntake: async () => queue,
    decideIntake: async (_p: string, id: string, body: Record<string, unknown>) => {
      decisions.push({ id, body });
      return {};
    },
    labels: async () => [{ id: 'l-refine', name: 'needs-refinement' }],
    updateWorkItem: async (_p: string, id: string, body: Record<string, unknown>) => {
      updates.push({ id, body });
      return {};
    },
    comment: async (_p: string, _id: string, html: string) => {
      comments.push(html);
      return {};
    },
  }) as unknown as PlaneClient;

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

  process.env.GATEWAY_TOKEN_KEY ??= 'a'.repeat(64);
  const { token } = await issueToken(pool, {
    name: `t-in-${randomUUID().slice(0, 8)}/worker`,
    principal: 'human:me@example.com',
    planeToken: 'plane_pat_test',
    planeUserId: ME,
  });
  const headers = { authorization: `Bearer ${token}` };
  return {
    get: (url: string) => app.inject({ method: 'GET', url, headers }),
    post: (url: string, body: unknown) => app.inject({ method: 'POST', url, headers, body: body as object }),
    viaTool: async (name: string, args: Record<string, unknown>) =>
      callTool(
        { app, pool, plane: null, rest: plane, ...(ask ? { askHuman: async () => ask } : {}) },
        await authenticate(pool, `Bearer ${token}`),
        `Bearer ${token}`,
        name,
        args,
      ),
  };
}

beforeEach(() => {
  forgetAccess();
  queue = [];
  enabled = true;
  decisions = [];
  updates = [];
  comments = [];
});

afterAll(async () => {
  await pool.end();
});

describe('the intake queue', () => {
  it('is what nobody has decided yet', () => {
    const rows = [
      row(INTAKE_STATUS.pending),
      row(INTAKE_STATUS.snoozed),
      row(INTAKE_STATUS.accepted),
      row(INTAKE_STATUS.declined),
      row(INTAKE_STATUS.duplicate),
    ];
    expect(undecided(rows).map((r) => r.status)).toEqual([INTAKE_STATUS.pending, INTAKE_STATUS.snoozed]);
  });

  it('lists waiting requests as text an agent can read', async () => {
    queue = [row(INTAKE_STATUS.pending), row(INTAKE_STATUS.accepted)];
    const h = await harness();
    const got = (await h.get(`/v1/intake?projectId=${PROJECT}`)).json();
    expect(got.enabled).toBe(true);
    expect(got.waiting).toHaveLength(1);
    expect(got.waiting[0]).toMatchObject({
      workItemId: queue[0]!.issue,
      readableId: 'SYNC-12',
      title: 'The export button does nothing',
      body: 'Clicked it twice .',
      status: 'pending',
    });
  });

  it('says so when intake is switched off, rather than reading as empty', async () => {
    enabled = false;
    const h = await harness();
    const got = (await h.get(`/v1/intake?projectId=${PROJECT}`)).json();
    expect(got.enabled).toBe(false);
    expect(got.note).toContain('switched off');
  });
});

describe('triage', () => {
  it('accepts, and grooms the item in the same call', async () => {
    queue = [row(INTAKE_STATUS.pending)];
    const id = queue[0]!.issue!;
    const h = await harness();
    const res = await h.post('/v1/triage', {
      projectId: PROJECT,
      workItemId: id,
      decision: 'accept',
      reason: 'Real bug, reproduced',
      priority: 'high',
      labels: ['needs-refinement'],
    });
    expect(res.statusCode).toBe(200);
    expect(decisions).toEqual([{ id, body: { status: INTAKE_STATUS.accepted } }]);
    expect(updates).toEqual([{ id, body: { labels: ['l-refine'], priority: 'high' } }]);
    expect(comments[0]).toContain('Accepted from intake');
    expect(comments[0]).toContain('Real bug, reproduced');
  });

  it('refuses an item that is not waiting in intake', async () => {
    // What keeps this from being a way to move any work item without its lease.
    queue = [row(INTAKE_STATUS.accepted)];
    const h = await harness();
    const res = await h.post('/v1/triage', {
      projectId: PROJECT,
      workItemId: queue[0]!.issue,
      decision: 'accept',
      reason: 'looks fine',
    });
    expect(res.statusCode).toBe(404);
    expect(decisions).toEqual([]);
  });

  it('needs the existing item to mark a duplicate', async () => {
    queue = [row(INTAKE_STATUS.pending)];
    const h = await harness();
    const res = await h.post('/v1/triage', {
      projectId: PROJECT,
      workItemId: queue[0]!.issue,
      decision: 'duplicate',
      reason: 'already tracked',
    });
    expect(res.statusCode).toBe(400);
    expect(decisions).toEqual([]);
  });

  it('will not decline on an agent\'s say-so', async () => {
    queue = [row(INTAKE_STATUS.pending)];
    const h = await harness();
    const body = { projectId: PROJECT, workItemId: queue[0]!.issue, decision: 'decline', reason: 'out of scope' };

    expect((await h.post('/v1/triage', body)).json().error).toBe('NEEDS_APPROVAL');
    // And not on its forged approval either: the field is only believed when
    // the tool layer wrote it after a person answered.
    const forged = await h.post('/v1/triage', { ...body, approvedBy: 'human:somebody' });
    expect(forged.json().error).toBe('NEEDS_APPROVAL');
    expect(decisions).toEqual([]);
  });

  it('declines once a person agrees, and records who', async () => {
    queue = [row(INTAKE_STATUS.pending)];
    const id = queue[0]!.issue!;
    const h = await harness('approved');
    const res = await h.viaTool('triage', {
      projectId: PROJECT,
      workItemId: id,
      decision: 'decline',
      reason: 'out of scope',
      approvedBy: 'human:somebody-the-model-made-up',
    });
    expect(res.isError).toBeFalsy();
    expect(decisions).toEqual([{ id, body: { status: INTAKE_STATUS.declined } }]);
    expect(comments[0]).toContain('approved by human:me@example.com');
    expect(comments[0]).not.toContain('made-up');
  });

  it('leaves it alone when the person says no', async () => {
    queue = [row(INTAKE_STATUS.pending)];
    const h = await harness('refused');
    const res = await h.viaTool('triage', {
      projectId: PROJECT,
      workItemId: queue[0]!.issue,
      decision: 'decline',
      reason: 'out of scope',
    });
    expect(res.isError).toBe(true);
    expect(decisions).toEqual([]);
  });
});
