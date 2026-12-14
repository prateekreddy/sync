import type { Check } from './ghcheck.js';

/**
 * Where an item lands when its lease is completed.
 *
 * `complete` used to take one boolean, `close`, and a boolean has two values
 * while finished work has three places to go:
 *
 *   done   — closed. The work is finished and nothing is waiting on anyone.
 *   review — finished by its author, waiting on a person: an open pull request,
 *            a sign-off, a decision. It stays under the author's name in the
 *            project's review state, so the board shows whose it is and that it
 *            is not in the pool.
 *   open   — this half is finished and the item is not. It goes back to the
 *            pool for whoever does the rest.
 *
 * The missing middle was reported from the board as "when I finish an issue but
 * it is still waiting for review, it resets to Todo with nobody assigned". There
 * was nowhere else for it to go. `close: true` declared an unmerged pull request
 * Done; `close: false` returned the item to Todo unassigned, which reads as work
 * nobody has started — and, since the gate saw an ordinary ready item, offered
 * the finished work to the next agent to do again. ALLOW_AGENT_CLOSE=false, the
 * setting described as "humans audit afterwards", took the second path for every
 * completion on the board.
 *
 * So the decision is made here, once, from what the gateway already knows.
 * `complete` has just asked GitHub about the citations: an open pull request is
 * evidence the work is waiting on a reviewer, and an agent should not have to
 * remember to say so for the board to be right.
 */
export type Ending = 'done' | 'review' | 'open';

export interface EndingChoice {
  ending: Ending;
  /** Why, when the gateway chose something the caller did not literally ask for. */
  because?: string;
}

export function chooseEnding(
  asked: { ending?: Ending | undefined; close?: boolean | undefined },
  checks: Pick<Check, 'status' | 'detail'>[],
  policy: { allowAgentClose: boolean; autoReview: boolean },
): EndingChoice {
  // What "humans close the work" has to mean. It used to send the item back to
  // the pool, which is the opposite of holding it for an audit.
  const closeOr = (because?: string): EndingChoice =>
    policy.allowAgentClose
      ? { ending: 'done', ...(because ? { because } : {}) }
      : {
          ending: 'review',
          because: 'this gateway leaves closing work to a person (ALLOW_AGENT_CLOSE=false)',
        };

  // Said outright: believed, except that an agent cannot close where closing is
  // a person's.
  if (asked.ending === 'done') return closeOr();
  if (asked.ending) return { ending: asked.ending };

  // Something cited is real and unmerged, and nothing cited has landed.
  const pending = checks.find((c) => c.status === 'pending');
  const waiting = pending && !checks.some((c) => c.status === 'landed') ? pending : undefined;

  // The legacy boolean. `close: false` was the only way to say "not done yet",
  // so it was used for two different things; an open pull request tells them
  // apart.
  if (asked.close === false) {
    return waiting
      ? { ending: 'review', because: `${waiting.detail}, so this is waiting on a reviewer rather than on more work` }
      : { ending: 'open' };
  }

  if (waiting && policy.autoReview) {
    return { ending: 'review', because: `${waiting.detail} — pass ending: "done" if it is finished regardless` };
  }
  return closeOr();
}
