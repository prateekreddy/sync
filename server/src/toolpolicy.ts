import type { Pool } from './db.js';
import type { Actor } from './auth.js';
import { GatewayError } from './errors.js';
import { heldBy } from './lease.js';
import { effectsOfFields, modeOf, targetsOfFields, type Effect, type Write } from './modes.js';
import type { PlaneClient } from './plane.js';

/**
 * What an agent may do with Plane's own tools.
 *
 * The gateway exists to enforce exactly one invariant: at most one agent works an
 * item at a time. Everything else is Plane's business, and Plane already has a
 * permission model — so this policy is deliberately tiny. It guards the lease and
 * nothing else, because a policy that tries to guard everything becomes a second,
 * worse copy of Plane's roles that drifts out of step with the real one.
 *
 * Two things are guarded:
 *
 *  1. `assignees` and `state` on an existing work item. These are the lease's
 *     representation in Plane's UI. An agent that can set them directly can make
 *     an item look claimed without claiming it, or quietly take one that another
 *     agent holds — the exact failure measured in docs/race2.py. So writing them
 *     requires actually holding the lease.
 *
 *  2. Schema-shaped destruction — deleting or re-grouping states, labels, cycles,
 *     modules. Deleting a state is the sharp one: the readiness gate reads state
 *     *groups* to decide what is claimable, so removing one can strand every item
 *     that referenced it. This needs the `destructive` capability, which agents do
 *     not get by default.
 */

/** Fields whose value in Plane *is* the lease. Writing them requires holding it. */
const LEASE_FIELDS = ['assignees', 'state'] as const;

/** Tools that reshape the structures the readiness gate depends on. */
const DESTRUCTIVE = new Set([
  'delete_state',
  'update_state',
  'create_state',
  'delete_label',
  // Renaming is deleting by another name: the gate matches blocking labels by
  // what they are called, so renaming `needs-human` un-gates every item
  // carrying it in one call.
  'update_label',
  'delete_cycle',
  'delete_module',
  'delete_issue_type',
  'delete_worklog',
  'delete_cycle_issue',
  'delete_module_issue',
]);

export const DESTRUCTIVE_CAPABILITY = 'destructive';

export interface PolicyContext {
  pool: Pool;
  actor: Actor;
  /**
   * The gateway's REST client, whose installed write check decides what a
   * restricted project permits (modes.ts). The same check every gateway write
   * goes through, asked here about a write Plane's MCP server will make — so the
   * two halves of the tool surface cannot disagree about a project.
   */
  plane?: PlaneClient;
  /** The project the call is addressed to, as the caller resolved it. */
  projectId?: string | null;
}

/**
 * What one of Plane's own tools would write, or null for a read.
 *
 * Every upstream tool is either named here or falls to 'other', which a
 * restricted project refuses: Plane's MCP catalogue is refreshed from the child
 * process, so a tool added upstream arrives here unannounced, and an allowlist
 * is the only shape that does not grant it by default.
 */
export function writeOfTool(
  name: string,
  args: Record<string, unknown>,
  projectId: string | null,
): Write | null {
  if (/^(get|list)_/.test(name)) return null;
  const data =
    args['issue_data'] && typeof args['issue_data'] === 'object'
      ? (args['issue_data'] as Record<string, unknown>)
      : {};
  const ids = (k: string) =>
    Array.isArray(args[k]) ? (args[k] as unknown[]).filter((x): x is string => typeof x === 'string') : [];
  const w = (effects: Effect[], extra: Partial<Write> = {}): Write => ({
    projectId,
    effects,
    what: name,
    ...extra,
  });

  switch (name) {
    case 'add_issue_comment':
      return w(['comment']);
    case 'update_issue':
      return w(effectsOfFields(data), {
        state: data['state'] ?? data['state_id'],
        targets: targetsOfFields(data),
      });
    case 'create_issue':
      return w(['create'], { targets: targetsOfFields(data) });
    case 'add_cycle_issues':
    case 'add_module_issues':
      return w(['membership'], { targets: ids('issues') });
    case 'delete_cycle_issue':
    case 'delete_module_issue':
    case 'transfer_cycle_issues':
      return w(['membership']);
    case 'create_worklog':
    case 'update_worklog':
    case 'delete_worklog':
      return w(['worklog']);
    case 'create_project':
      // Names no project and touches none that exists.
      return { projectId: null, effects: ['structure'], what: name };
  }
  if (/^(create|update|delete)_(cycle|module|label|state|issue_type)$/.test(name)) {
    return w(['structure']);
  }
  return w(['other']);
}

/**
 * Throws if the call is not permitted. Returns the arguments to actually forward,
 * which may differ from those supplied — see the `update_issue` case.
 */
export async function checkToolCall(
  ctx: PolicyContext,
  name: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  if (DESTRUCTIVE.has(name) && !ctx.actor.capabilities.includes(DESTRUCTIVE_CAPABILITY)) {
    throw new GatewayError(
      'FORBIDDEN',
      `"${name}" changes structures the readiness gate depends on and needs the "${DESTRUCTIVE_CAPABILITY}" capability`,
      { tool: name },
    );
  }

  // What a restricted project permits, asked of the same check every gateway
  // write goes through. Before the lease rule below, because a restricted
  // project has no leases and the rule's answer would be the wrong refusal.
  const projectId = ctx.projectId ?? null;
  const write = writeOfTool(name, args, projectId);
  if (write && ctx.plane) await ctx.plane.checkWrite(write);

  if (name !== 'update_issue') return args;

  // A state change in a restricted project needs no lease — there are none
  // there to hold. The write check above has already refused every other field
  // and a move to Cancelled. What it cannot see is whether the item is in the
  // project the call names, so that is asked here: a lease-free state write
  // addressed to a restricted project must not land on an item elsewhere.
  if (write && ctx.plane && projectId && (await modeOf(ctx.pool, projectId)) === 'annotate') {
    const issueId = args['issue_id'];
    if (typeof issueId !== 'string') {
      throw new GatewayError('INVALID', 'update_issue requires issue_id', { tool: name });
    }
    await ctx.plane.getWorkItem(projectId, issueId);
    return args;
  }

  const data = args['issue_data'];
  if (!data || typeof data !== 'object') return args;

  const touched = LEASE_FIELDS.filter((f) => f in (data as Record<string, unknown>));
  if (touched.length === 0) return args;

  const issueId = typeof args['issue_id'] === 'string' ? args['issue_id'] : undefined;
  if (!issueId) {
    throw new GatewayError('INVALID', 'update_issue requires issue_id', { tool: name });
  }

  const held = await heldBy(ctx.pool, ctx.actor.holder);
  if (held.some((l) => l.workItemId === issueId)) return args;

  throw new GatewayError(
    'NOT_HOLDER',
    `Setting ${touched.join(' and ')} on a work item you do not hold would bypass the lease. ` +
      `Claim it first — claim() sets these for you.`,
    { tool: name, workItemId: issueId, fields: touched },
  );
}
