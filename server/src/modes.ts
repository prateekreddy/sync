import type { Pool } from './db.js';
import { GatewayError } from './errors.js';
import type { PlaneClient, State } from './plane.js';

/**
 * How much of a project agents may change.
 *
 * `full` is everything this gateway has always done. `annotate` is for projects
 * people keep by hand: agents may comment on an item, move its state (never to
 * Cancelled) and keep a notes block at the foot of its description — and nothing
 * that adds to the board. No new items, labels, relations or assignees, and none
 * of the gateway's own bookkeeping either: claim comments, review-sweep items, a
 * review state it creates.
 *
 * Decided in ONE place, by what a write does rather than by who asked for it.
 * Every write the gateway sends to Plane goes through `PlaneClient`, which
 * describes it as a `Write` and asks `ModeGuard.check` before sending; the Plane
 * tool policy describes the calls it forwards to Plane's MCP server the same way
 * and asks the same function. A route, a background sweep, or a write path added
 * next year is covered without anyone remembering to add a check — the failure
 * this shape exists to make impossible is the third caller nobody gated.
 */
export type ProjectMode = 'full' | 'annotate';
export const PROJECT_MODES: readonly ProjectMode[] = ['full', 'annotate'];

/** What a write changes. Coarse on purpose: the policy needs nothing finer. */
export type Effect =
  | 'create' // a new work item
  | 'edit' // name, priority, dates, estimate… fields that are not below
  | 'state'
  | 'assign'
  | 'label'
  | 'describe' // the whole description
  | 'notes' // only the agent notes block of the description
  | 'comment'
  | 'relate' // relations, parent, links to other items
  | 'membership' // cycle and module membership
  | 'structure' // cycles, modules, labels, states, types themselves
  | 'intake'
  | 'worklog'
  | 'other';

/** The whole of what an annotate project permits. */
export const ANNOTATE_PERMITS: ReadonlySet<Effect> = new Set<Effect>(['comment', 'state', 'notes']);

export interface Write {
  /** The project the request is addressed to. Null when the call names none. */
  projectId: string | null;
  effects: Effect[];
  /** The state being set, when `effects` includes 'state'. A uuid. */
  state?: unknown;
  /**
   * Other work items the write reaches: a parent, the far end of a relation,
   * items added to a cycle. They may live in another project, and that project's
   * mode applies to them — linking to an item changes how it reads in Plane.
   */
  targets?: string[];
  /** What to call it in a refusal: a tool name or a gateway operation. */
  what: string;
}

/**
 * Item fields -> effect. Anything not named is 'edit'.
 *
 * Keys a Plane PATCH accepts are many and grow with releases; an unknown one
 * landing in 'edit' is refused in annotate projects, which is the safe direction.
 */
const FIELD_EFFECT: Record<string, Effect> = {
  state: 'state',
  state_id: 'state',
  assignees: 'assign',
  assignee_ids: 'assign',
  labels: 'label',
  label_ids: 'label',
  description_html: 'describe',
  description: 'describe',
  description_stripped: 'describe',
  description_binary: 'describe',
  parent: 'relate',
  parent_id: 'relate',
  cycle_id: 'membership',
  module_ids: 'membership',
};

export function effectsOfFields(body: Record<string, unknown>): Effect[] {
  const out = new Set<Effect>();
  for (const k of Object.keys(body)) out.add(FIELD_EFFECT[k] ?? 'edit');
  // An update naming no field is not "changes nothing" to a check that passes
  // whatever has no refused effect. Whatever it is, it is not one of the
  // permitted three.
  return out.size ? [...out] : ['other'];
}

/** The ids a body points at in other items. */
export function targetsOfFields(body: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ['parent', 'parent_id']) {
    const v = body[k];
    if (typeof v === 'string' && v) out.push(v);
  }
  return out;
}

const norm = (id: string) => id.trim().toLowerCase();

/** Every project in annotate mode. Read fresh: see the migration for why. */
export async function annotatedProjects(pool: Pool): Promise<Set<string>> {
  const { rows } = await pool.query<{ project_id: string }>(
    `select project_id from project_mode where mode = 'annotate'`,
  );
  return new Set(rows.map((r) => norm(r.project_id)));
}

export async function modeOf(pool: Pool, projectId: string): Promise<ProjectMode> {
  return (await annotatedProjects(pool)).has(norm(projectId)) ? 'annotate' : 'full';
}

/** The refusal, worded for an agent that should stop rather than look for a way round. */
export function annotateRefusal(
  identifier: string | undefined,
  what: string,
  detail: Record<string, unknown> = {},
): GatewayError {
  const name = identifier ?? 'This project';
  return new GatewayError(
    'FORBIDDEN',
    `${name} is kept by hand, so agents may only comment on its items, change their state ` +
      `(not to Cancelled) and keep notes with the \`notes\` tool. "${what}" would change ` +
      `more than that.`,
    { mode: 'annotate', ...detail },
    'Do not retry this or reach the same change another way. Say what you would have done ' +
      'in a comment on the item, or ask a person to make the change in Plane.',
  );
}

/**
 * The one decision. Install with `PlaneClient.guardWith`.
 *
 * Fails closed throughout: a mode that cannot be read, a state that cannot be
 * placed, a target whose project cannot be told — each refuses the write rather
 * than letting it through on a guess.
 */
export class ModeGuard {
  /** `${annotatedProject}:${itemId}` -> is it there. Item ids never change project in CE. */
  private membership = new Map<string, { at: number; inside: boolean }>();

  constructor(
    private readonly pool: Pool,
    /** Reads as the gateway's own account, which can see every project. */
    private readonly reader: PlaneClient,
    private readonly ttlMs = 600_000,
  ) {}

  async check(w: Write): Promise<void> {
    let annotated: Set<string>;
    try {
      annotated = await annotatedProjects(this.pool);
    } catch (err) {
      throw new GatewayError(
        'UPSTREAM',
        'Could not read which projects are restricted, so nothing was written. Retry shortly.',
        { cause: String(err), what: w.what },
      );
    }
    // The common install has no restricted project at all, and pays one query.
    if (annotated.size === 0) return;

    const project = w.projectId ? norm(w.projectId) : null;
    if (project && annotated.has(project)) {
      const refused = w.effects.filter((e) => !ANNOTATE_PERMITS.has(e));
      if (refused.length) {
        throw annotateRefusal(this.reader.identifierFor(project), w.what, {
          projectId: project,
          effects: refused,
        });
      }
      if (w.effects.includes('state')) await this.checkState(project, w);
    }

    for (const target of w.targets ?? []) {
      for (const a of annotated) {
        if (a === project) continue;
        if (await this.inside(a, target)) {
          throw annotateRefusal(this.reader.identifierFor(a), w.what, {
            projectId: a,
            workItemId: target,
            effects: ['relate'],
          });
        }
      }
    }
  }

  private async checkState(project: string, w: Write): Promise<void> {
    const id = typeof w.state === 'string' ? w.state : null;
    const find = (all: State[]) => all.find((s) => norm(s.id) === norm(id ?? ''));
    let state = id ? find(await this.reader.states(project)) : undefined;
    // A state a person added a moment ago is not in a minute-old cache. Asked
    // once more, fresh, before being refused as unknown.
    if (id && !state) state = find(await this.reader.states(project, 0));
    if (!state) {
      throw new GatewayError(
        'INVALID',
        `"${String(w.state)}" is not a state in this project, so it cannot be checked ` +
          `against what agents may do here.`,
        { projectId: project, state: w.state, what: w.what },
      );
    }
    if (state.group === 'cancelled') {
      throw annotateRefusal(this.reader.identifierFor(project), `${w.what} → ${state.name}`, {
        projectId: project,
        effects: ['state'],
        state: state.name,
      });
    }
  }

  /** Is this item in that project? Unknown is an error, never a "no". */
  private async inside(project: string, itemId: string): Promise<boolean> {
    const key = `${project}:${norm(itemId)}`;
    const hit = this.membership.get(key);
    if (hit && Date.now() - hit.at < this.ttlMs) return hit.inside;
    let inside: boolean;
    try {
      await this.reader.getWorkItem(project, itemId);
      inside = true;
    } catch (err) {
      if (!(err instanceof GatewayError && err.code === 'NOT_FOUND')) {
        throw new GatewayError(
          'UPSTREAM',
          'Could not tell whether this write reaches a restricted project, so nothing was ' +
            'written. Retry shortly.',
          { workItemId: itemId, cause: err instanceof Error ? err.message : String(err) },
        );
      }
      inside = false;
    }
    if (this.membership.size > 5_000) this.membership.clear();
    this.membership.set(key, { at: Date.now(), inside });
    return inside;
  }
}

// ── the agent notes block ──────────────────────────────────────────────────

/** The heading the block is found by. Matched on text, so a re-save in the editor keeps it. */
export const NOTES_HEADING = 'Agent notes';

/**
 * Where the notes block starts: the LAST `<h3>Agent notes</h3>`, and the rule
 * directly above it if there is one.
 *
 * Found by the heading's text rather than by a comment or a data attribute,
 * because Plane's editor keeps only what its schema knows: a person saving the
 * description once would strip an HTML comment or an unknown attribute, and the
 * next agent write would then append a second block. A rule and a heading are
 * ordinary content, and survive.
 */
const HEADING = new RegExp(`<h3[^>]*>\\s*${NOTES_HEADING}\\s*</h3>`, 'gi');
const RULE_BEFORE = /<hr[^>]*\/?>\s*$/i;

/** The description split into the part people own and the agents' block. */
export function splitNotes(html: string): { human: string; notes: string | null } {
  let last: RegExpExecArray | null = null;
  for (const m of html.matchAll(HEADING)) last = m as RegExpExecArray;
  if (!last) return { human: html, notes: null };
  let start = last.index;
  const before = html.slice(0, start);
  const rule = RULE_BEFORE.exec(before);
  if (rule) start = rule.index;
  return {
    human: html.slice(0, start),
    notes: html.slice(last.index + last[0].length),
  };
}

/**
 * The description with its notes block replaced or extended.
 *
 * Everything above the block is returned byte for byte. When no block exists —
 * including when someone deleted its heading — a new one is appended, which can
 * leave an orphaned old block in the text but never overwrites a person's words.
 */
export function withNotes(html: string, entry: string, replace: boolean): string {
  const { human, notes } = splitNotes(html ?? '');
  const body = replace || notes === null ? entry : `${notes}${entry}`;
  return `${human}<hr><h3>${NOTES_HEADING}</h3>${body}`;
}

/**
 * Gateway operations that need a project where agents may add to the board.
 *
 * Not a second copy of the decision above. That one is about what a Plane
 * write changes; this is about the gateway's own operations whose purpose is
 * the lease or the board's shape — `next` and `claim` have nothing to do in a
 * project without leases, and `capture` would get most of the way through its
 * work before the write check stopped it. Refusing them at the door is the
 * clear answer; the write check stays the one that holds if this list is wrong.
 */
export const NEEDS_FULL_MODE: ReadonlySet<string> = new Set([
  '/v1/capture',
  '/v1/decompose',
  '/v1/gather',
  '/v1/triage',
  '/v1/next',
  '/v1/claim',
  '/v1/link',
  '/v1/constrain',
  '/v1/unlink',
]);
