import type { Actor } from './auth.js';
import { GatewayError } from './errors.js';
import { escapeHtml } from './html.js';
import { resolveLabels } from './labels.js';
import { log } from './log.js';
import { INTAKE_STATUS, type IntakeItem, type PlaneClient, type WorkItem } from './plane.js';
import { readableId } from './view.js';

/**
 * Intake: the door people who are not on the board come in through.
 *
 * The architecture has drawn `non-devs ──▶ Plane Intake` from the first day and
 * nothing was ever built behind the arrow. Provisioning did not switch the
 * feature on, and where somebody had switched it on by hand a submission was
 * invisible to every agent: Plane parks it in a `triage` state that its
 * work-item listing, its single-item read and its search all leave out. So a
 * request sat until a person happened to open the Intake tab — and the one queue
 * built for people who cannot chase their request was the only one nothing ever
 * looked at.
 *
 * Two tools close it, and they are deliberately not symmetrical:
 *
 *   intake  — read the queue. Anyone who can read the project.
 *   triage  — decide one submission.
 *
 * Accepting, marking a duplicate and snoozing are an agent's to do. Each is
 * reversible in Plane, none of them discards anything, and an accepted item
 * still has to pass the readiness gate before anyone can claim it — so the worst
 * a wrong accept does is put one more item on the backlog. DECLINING is a
 * person's: it tells somebody outside the team that what they asked for will not
 * happen, and that is not a thing an agent should say on its own authority. It
 * goes through the same approval question `gather` uses.
 *
 * Decisions are written as the gateway's own account, because Plane applies an
 * intake status change only for a project admin and silently ignores it from an
 * ordinary member — which is what an agent's token usually is. The comment left
 * on the item names the agent and the person it acts for, since Plane's byline
 * then names neither.
 */

export interface IntakeView {
  workItemId: string;
  readableId: string;
  title: string;
  /** The submission's text, tags removed. Often thin: this is why triage exists. */
  body: string;
  priority: WorkItem['priority'];
  status: 'pending' | 'snoozed';
  submittedAt?: string | undefined;
  snoozedUntil?: string | undefined;
}

const text = (html: string | undefined): string =>
  (html ?? '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

const BODY_LIMIT = 2000;

/** The work item behind an intake row. Plane has spelled this two ways. */
const itemId = (row: IntakeItem): string | undefined => row.issue ?? row.issue_detail?.id;

/**
 * Undecided submissions: pending, and snoozed ones whose snooze has run out.
 * Plane's listing already leaves out anything still snoozed.
 */
export function undecided(rows: IntakeItem[]): IntakeItem[] {
  return rows.filter(
    (r) =>
      (r.status === INTAKE_STATUS.pending || r.status === INTAKE_STATUS.snoozed) &&
      itemId(r) !== undefined,
  );
}

export interface IntakeQueue {
  projectId: string;
  /**
   * False when the project has intake switched off, so an empty `waiting` is
   * not read as an empty queue. Nothing can arrive until it is on.
   */
  enabled: boolean;
  waiting: IntakeView[];
  note?: string;
}

export async function intakeQueue(plane: PlaneClient, projectId: string): Promise<IntakeQueue> {
  if (!(await plane.intakeEnabled(projectId))) {
    return {
      projectId,
      enabled: false,
      waiting: [],
      note:
        'Intake is switched off for this project, so nobody outside it can submit a request. ' +
        'A project admin turns it on in Plane under Project settings → Features → Intake.',
    };
  }

  const identifier = plane.identifierFor(projectId);
  const waiting = undecided(await plane.listIntake(projectId))
    .map((r): IntakeView => {
      const d = r.issue_detail ?? {};
      const body = text(d.description_html);
      return {
        workItemId: itemId(r) as string,
        readableId: readableId(d.sequence_id ?? 0, identifier),
        title: d.name ?? '(untitled)',
        body: body.length > BODY_LIMIT ? `${body.slice(0, BODY_LIMIT)}…` : body,
        priority: d.priority ?? 'none',
        status: r.status === INTAKE_STATUS.snoozed ? 'snoozed' : 'pending',
        ...(d.created_at || r.created_at ? { submittedAt: d.created_at ?? r.created_at } : {}),
        ...(r.snoozed_till ? { snoozedUntil: r.snoozed_till } : {}),
      };
    })
    // Oldest first: the person who has waited longest is the one to answer.
    .sort((a, b) => (a.submittedAt ?? '').localeCompare(b.submittedAt ?? ''));

  return { projectId, enabled: true, waiting };
}

/**
 * How many submissions are waiting, or null when that could not be read.
 *
 * For `board`, where it must never fail the call it rides on and must not cost
 * a request on a project that has intake off — hence the listing alone, with no
 * enabled check: off and empty both count zero, and zero is not reported. One
 * page and no retries, so the count tops out at a hundred, which says "look"
 * just as well.
 */
export async function intakeWaiting(plane: PlaneClient, projectId: string): Promise<number | null> {
  try {
    return undecided(await plane.peekIntake(projectId)).length;
  } catch {
    return null;
  }
}

export interface TriageInput {
  projectId: string;
  workItemId: string;
  decision: 'accept' | 'decline' | 'duplicate' | 'snooze';
  /** Why. Written on the item, where the person who asked can read it. */
  reason: string;
  /** For `duplicate`: the existing item this repeats. */
  duplicateOf?: string | undefined;
  /** For `snooze`: when it should come back. */
  snoozeUntil?: string | undefined;
  /** For `accept`: set while accepting, so the item arrives on the backlog groomed. */
  priority?: WorkItem['priority'] | undefined;
  labels?: string[] | undefined;
  /** Set by the server after a person answers. See tools.ts GRANT_FIELDS. */
  approvedBy?: string | undefined;
}

export interface TriageResult {
  workItemId: string;
  readableId: string;
  decision: TriageInput['decision'];
  /** What the caller does next, when there is something. */
  next?: string;
  /** Parts of the request that did not take effect. */
  notApplied?: string[];
}

export async function triage(
  plane: PlaneClient,
  actor: Actor,
  input: TriageInput,
): Promise<TriageResult> {
  // Only what is actually waiting. This is also what keeps the tool from being
  // a way to move an ordinary work item's state without holding its lease: an
  // id that is not in the queue is refused before anything is written.
  const row = undecided(await plane.listIntake(input.projectId)).find(
    (r) => itemId(r) === input.workItemId,
  );
  if (!row) {
    throw new GatewayError(
      'NOT_FOUND',
      'That item is not waiting in this project\'s intake — it was already decided, or it never came in through intake.',
      { workItemId: input.workItemId },
      'Call intake to see what is waiting. An item already on the board is worked with claim, not triage.',
    );
  }

  const rid = readableId(row.issue_detail?.sequence_id ?? 0, plane.identifierFor(input.projectId));
  const title = row.issue_detail?.name ?? '(untitled)';

  if (input.decision === 'duplicate' && !input.duplicateOf) {
    throw new GatewayError('INVALID', 'duplicate needs duplicateOf — the existing item this repeats.', {
      workItemId: input.workItemId,
    });
  }
  if (input.decision === 'snooze' && !input.snoozeUntil) {
    throw new GatewayError('INVALID', 'snooze needs snoozeUntil — the date it should come back.', {
      workItemId: input.workItemId,
    });
  }

  if (input.decision === 'decline' && !input.approvedBy) {
    throw new GatewayError(
      'NEEDS_APPROVAL',
      'Declining tells the person who asked that it will not be done, so a person has to agree to it.',
      {
        workItemId: input.workItemId,
        question: `Decline the intake request ${rid} "${title}"?\n\nReason: ${input.reason}`,
        grant: 'approvedBy',
        recovery:
          'Ask the person you are working with. Without an answer leave it in intake — snooze it, ' +
          'or accept it with the label needs-human so a person decides on the board.',
      },
    );
  }

  const by = `${escapeHtml(actor.holder)} — for ${escapeHtml(actor.principal)}`;
  const note = (verdict: string) =>
    `<p>${verdict}: ${escapeHtml(input.reason)}</p><p><em>Triaged by ${by}` +
    (input.approvedBy ? `, approved by ${escapeHtml(input.approvedBy)}` : '') +
    `</em></p>`;
  // Best-effort and as the gateway's account, like the decision itself. Whether
  // Plane takes a comment on an item still in triage is its own business; the
  // decision is what matters and has landed or thrown by the time this runs.
  const say = (html: string) =>
    plane.comment(input.projectId, input.workItemId, html).catch((err: unknown) => {
      log.warn({ err, workItemId: input.workItemId }, 'triage note could not be written');
    });

  const base = { workItemId: input.workItemId, readableId: rid, decision: input.decision };

  switch (input.decision) {
    case 'accept': {
      await plane.decideIntake(input.projectId, input.workItemId, { status: INTAKE_STATUS.accepted });

      // Groomed in the same call, because an accepted submission is otherwise an
      // ordinary backlog item the moment it lands — and one a non-developer
      // wrote, which is the item least likely to survive an agent claiming it
      // unread. Not allowed to fail the accept: that has happened.
      const notApplied: string[] = [];
      try {
        const labels = input.labels?.length
          ? await resolveLabels(plane, input.projectId, input.labels)
          : [];
        if (labels.length || input.priority) {
          await plane.updateWorkItem(input.projectId, input.workItemId, {
            ...(labels.length ? { labels } : {}),
            ...(input.priority ? { priority: input.priority } : {}),
          });
        }
      } catch (err) {
        log.warn({ err, workItemId: input.workItemId }, 'accepted, but labels/priority were not applied');
        if (input.labels?.length) notApplied.push('labels');
        if (input.priority) notApplied.push('priority');
      }
      await say(note('Accepted from intake'));
      return {
        ...base,
        ...(notApplied.length ? { notApplied } : {}),
        next:
          'It is on the backlog now and goes through the ordinary gate. If the request is too thin ' +
          'to act on, rewrite its description with plane_issues update before anyone claims it, or ' +
          'label it needs-refinement.',
      };
    }
    case 'duplicate':
      await say(note('Marked a duplicate'));
      await plane.decideIntake(input.projectId, input.workItemId, {
        status: INTAKE_STATUS.duplicate,
        duplicate_to: input.duplicateOf,
      });
      return base;
    case 'snooze':
      await plane.decideIntake(input.projectId, input.workItemId, {
        status: INTAKE_STATUS.snoozed,
        snoozed_till: input.snoozeUntil,
      });
      return base;
    case 'decline':
      await say(note('Declined'));
      await plane.decideIntake(input.projectId, input.workItemId, { status: INTAKE_STATUS.declined });
      return base;
  }
}
