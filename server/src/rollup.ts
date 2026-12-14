import { log } from './log.js';
import type { PlaneClient, State, WorkItem } from './plane.js';
import { serial } from './serial.js';

/**
 * A container's state, derived from its children.
 *
 * Plane does not roll a parent's state up from its sub-items, and until now
 * neither did the gateway — so a container showed whatever was typed the moment
 * it was created and was never touched again. That is tolerable while a board is
 * a flat list, because nothing is a container. It stops being tolerable the
 * moment a human reads the top level, because the top level is *entirely*
 * containers: every row's status column is then wrong, and a list that is
 * confidently wrong is worse than no list at all.
 *
 * This has to be a write into Plane rather than something derived at read time.
 * Deriving it would fix `tree` and `board` and leave Plane's own UI — the thing
 * a person actually opens — still lying.
 *
 * One rule, in `rolledGroup`, and one deliberate asymmetry: a container is never
 * dragged back *out* of a done group. Closing a container is a human decision,
 * and reopening it under them is worse than a stale row.
 */

type Group = State['group'];

/**
 * Which items somebody holds right now, asked only when a container is about to
 * be closed.
 *
 * A container that is HELD is never closed from here. Its holder will complete
 * it, and closing it under them was read back by revoke.ts — whose definition of
 * a human takeback includes "moved to a finished state while held" — as a person
 * having closed the item: an agent that claimed a parent, decomposed it and
 * finished the last child had its lease revoked thirty seconds later with "stop
 * working it and do not submit results", by the gateway's own derived write.
 *
 * A thunk so the common case, which closes nothing, never asks.
 */
export type HeldCheck = () => Promise<ReadonlySet<string>>;
const NOT_HELD: HeldCheck = async () => new Set();

const DONE = new Set<Group>(['completed', 'cancelled']);

/**
 * What a container's state group should be, or null to leave it alone.
 *
 * Null rather than "the current group" so the caller can tell "already right"
 * from "must change", and skip the write. Most nudges land here: a child moving
 * within a group its siblings already cover changes nothing.
 */
export function rolledGroup(current: Group | undefined, children: Group[]): Group | null {
  // Not a container. An item with no sub-items owns its own state.
  if (!children.length) return null;

  // The asymmetry. Also what stops a reopened child from silently reopening a
  // whole chain of containers a human closed on purpose.
  if (current && DONE.has(current)) return null;

  if (children.every((g) => DONE.has(g))) {
    // Every child cancelled is not the same event as every child finished, and
    // a container that reads "Done" for work that was abandoned is the same
    // class of lie this whole file exists to remove.
    const want: Group = children.every((g) => g === 'cancelled') ? 'cancelled' : 'completed';
    return want === current ? null : want;
  }

  // Any child underway means the container is underway. Deliberately one-way:
  // a child released back to the pool does not un-start its parent, because the
  // work on it has in fact begun.
  //
  // Some finished and some not yet begun is underway too. It read as nothing at
  // all, so a container three-quarters done sat in Backlog until somebody
  // happened to be holding a child.
  if (children.some((g) => g === 'started') || children.some((g) => DONE.has(g))) {
    return current === 'started' ? null : 'started';
  }

  return null;
}

/**
 * Recompute every container in a project, deepest first.
 *
 * The nudge below is best-effort: it is fired and not awaited, and a Plane outage
 * or a gateway restart mid-write loses it silently. Without something that
 * recomputes from scratch, one lost write leaves a container wrong indefinitely —
 * and a status that is wrong forever is the exact condition this whole file
 * exists to remove, arriving by a slower route.
 *
 * Takes the items and states it works from rather than fetching them, because its
 * one caller — the periodic structural review — has already read both. A sweep
 * that doubled the review's Plane traffic to repair a display would not be worth
 * running.
 *
 * Deepest first so a parent is decided from children this same pass has already
 * corrected, in one traversal rather than iterating to a fixed point.
 */
export async function rollUpProject(
  plane: PlaneClient,
  projectId: string,
  items: WorkItem[],
  states: State[],
  held: HeldCheck = NOT_HELD,
): Promise<{ changed: number; failed: number }> {
  const groupOfState = new Map(states.map((s) => [s.id, s.group]));
  const byId = new Map(items.map((i) => [i.id, i]));
  const childrenOf = new Map<string, WorkItem[]>();
  for (const i of items) {
    if (!i.parent) continue;
    const kids = childrenOf.get(i.parent);
    if (kids) kids.push(i);
    else childrenOf.set(i.parent, [i]);
  }

  const depth = new Map<string, number>();
  const depthOf = (id: string, seen: Set<string>): number => {
    const memo = depth.get(id);
    if (memo !== undefined) return memo;
    if (seen.has(id)) return 0; // a cycle Plane should not permit; do not hang on it
    const parent = byId.get(id)?.parent;
    seen.add(id);
    const d = parent && byId.has(parent) ? depthOf(parent, seen) + 1 : 0;
    depth.set(id, d);
    return d;
  };

  const group = new Map<string, Group | undefined>(
    items.map((i) => [i.id, groupOfState.get(i.state)]),
  );

  const containers = items
    .filter((i) => (childrenOf.get(i.id) ?? []).length > 0)
    .sort((a, b) => depthOf(b.id, new Set()) - depthOf(a.id, new Set()));

  let changed = 0;
  let failed = 0;
  for (const container of containers) {
    const kids = childrenOf.get(container.id) ?? [];
    const want = rolledGroup(
      group.get(container.id),
      kids.map((k) => group.get(k.id)).filter((g): g is Group => g !== undefined),
    );
    if (!want) continue;
    if (DONE.has(want) && (await held()).has(container.id)) continue;
    const target = await plane.stateByGroup(projectId, want);
    if (!target) continue;
    try {
      await serial(container.id, async () => {
        await plane.updateWorkItem(projectId, container.id, { state: target.id });
      });
      group.set(container.id, want);
      changed++;
      log.info({ workItemId: container.id, group: want }, 'container state repaired by sweep');
    } catch (err) {
      // One container that Plane will not take must not stop the rest being
      // repaired: this is the pass that exists to catch what the live path lost.
      failed++;
      log.warn({ err, workItemId: container.id }, 'container state repair failed');
    }
  }
  return { changed, failed };
}

/**
 * Walk up from a child whose state just changed, fixing every container above it.
 *
 * Called past the commit point of a mirror write and never awaited by the request
 * that caused it — a claim must not get slower because the item happened to have
 * a parent. Best-effort throughout: a rollup that fails leaves a stale row, which
 * is exactly the state everything was in before this existed.
 *
 * Cost: one cheap read to learn whether there is a parent at all, and only then
 * the project listing that finding siblings requires. Most items have no parent,
 * so most calls stop at the first line.
 *
 * The walk continues past an ancestor that needed no change rather than stopping
 * there. It costs nothing — everything above is decided in memory — and it means
 * a chain left inconsistent by an earlier dropped write is repaired the next time
 * anything beneath it moves.
 */
export async function rollUp(
  plane: PlaneClient,
  projectId: string,
  childId: string,
  held: HeldCheck = NOT_HELD,
): Promise<void> {
  const child = await plane.getWorkItem(projectId, childId).catch(() => null);
  if (!child?.parent) return;

  const [items, states] = await Promise.all([
    plane.listWorkItems(projectId),
    plane.states(projectId),
  ]);

  const byId = new Map(items.map((i) => [i.id, i]));
  const groupOfState = new Map(states.map((s) => [s.id, s.group]));
  const childrenOf = new Map<string, WorkItem[]>();
  for (const i of items) {
    if (!i.parent) continue;
    const kids = childrenOf.get(i.parent);
    if (kids) kids.push(i);
    else childrenOf.set(i.parent, [i]);
  }

  // Current group per item, and then what we have just written — so an ancestor
  // two levels up is decided from the parent's new state rather than the one the
  // listing was fetched with.
  const group = new Map<string, Group | undefined>(
    items.map((i) => [i.id, groupOfState.get(i.state)]),
  );

  // `update_issue` can set any parent and Plane does not stop it, so a cycle is
  // reachable by mistake. Looping forever on someone's typo is a worse failure
  // than repairing the part of the chain we could safely walk.
  const seen = new Set<string>([childId]);
  let cursor: string | null = child.parent;

  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const parent: WorkItem | undefined = byId.get(cursor);
    if (!parent) return;

    const kids = childrenOf.get(cursor) ?? [];
    const want = rolledGroup(
      group.get(cursor),
      kids.map((k) => group.get(k.id)).filter((g): g is Group => g !== undefined),
    );

    if (want && DONE.has(want) && (await held()).has(cursor)) return;

    if (want) {
      const target = await plane.stateByGroup(projectId, want);
      // A project with no state in that group is a project we cannot express the
      // answer in. Nothing to do, and nothing above can be decided either.
      if (!target) return;
      const id = cursor;
      try {
        // Through the shared chain, keyed on the container, so this queues behind
        // that container's own claim or completion instead of racing it — and so
        // two children finishing at once produce two ordered writes rather than
        // two concurrent ones.
        await serial(id, async () => {
          // No comment accompanies it. This is a derived fact rather than an
          // event, and a container would otherwise collect one note per child.
          await plane.updateWorkItem(projectId, id, { state: target.id });
        });
      } catch (err) {
        log.warn({ err, workItemId: id, op: 'rollup' }, 'container state rollup failed');
        return;
      }
      group.set(id, want);
      log.info({ workItemId: id, group: want }, 'container state rolled up');
    }

    cursor = parent.parent;
  }
}
