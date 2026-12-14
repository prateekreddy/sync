/**
 * What counts as evidence in a completion.
 *
 * `complete` takes free text and accepts anything, including "done". The lease
 * ends and the item closes on an agent's unverified word, and nothing downstream
 * can tell a completion backed by a merged PR from one backed by nothing.
 *
 * This half asks only "did you cite anything at all", which needs nothing but the
 * string. Whether what was cited actually exists is a separate question with a
 * separate answer — see ghcheck.ts, which asks GitHub while the agent is still on
 * the call.
 *
 * A pure predicate over a string, deliberately: detection is a primitive, and
 * what to do about a completion with no evidence is policy the caller applies.
 */

export type EvidenceKind = 'commit' | 'url' | 'file' | 'workItem';

export interface Evidence {
  kind: EvidenceKind;
  value: string;
}

/**
 * A hex run of 7-40 characters, which is how git abbreviates and spells a sha.
 *
 * The neighbour test does the real work, and `\b` alone did not: a hyphen IS a
 * word boundary, so every uuid handed over two "commits". Measured closing
 * SYNC-87, whose outcome quoted the session id it had just produced —
 * `b12e9747-49c2-4b77-bc72-c1a6fe82d1eb` yielded `b12e9747` and `c1a6fe82d1eb`
 * alongside the three real shas.
 *
 * Harmless only while nothing checks. Turn evidence checking on and those two
 * resolve to no commit, so a completion backed by three real ones is flagged for
 * citing two that do not exist — and the flag that means "this claim of doneness
 * is backed by nothing" fires hardest on the completions that showed their work,
 * because a thorough outcome is exactly the kind that quotes an id.
 *
 * So a candidate is rejected when either neighbour is hex or a hyphen. A word
 * like "deadbeef" in prose still counts, since it is indistinguishable from a
 * short sha and a false positive there costs nothing; `deadbeef-cafe` does not,
 * which is the trade this makes and is the right way round.
 */
//
// And it must contain a letter. `[0-9a-f]{7,40}` also matches any long number,
// so "processed 1500000 rows on 20260810" cited two commits; with a token both
// came back 404 and honest work was labelled evidence-missing. A real sha with
// no a-f in it is about a one-in-thirty chance at seven characters and
// vanishing at forty — and the cost of missing one is `unchecked`, where the
// cost of the false positive was an accusation.
const COMMIT = /(?<![0-9a-f-])(?=\d*[a-f])[0-9a-f]{7,40}(?![0-9a-f-])/g;
const URL = /\bhttps?:\/\/[^\s<>"')]+/g;
/** A path with an extension, optionally with :line — how anyone cites code. */
const FILE = /\b[\w.-]+(?:\/[\w.-]+)+\.\w{1,10}(?::\d+)?\b/g;
/**
 * Plane's own readable identifier, e.g. SYNC-42 or #42.
 *
 * No leading `\b` on the `#` alternative: a word boundary needs a word character
 * on one side, and " #17" has none, so anchoring it there matches nothing.
 */
const WORK_ITEM = /(?:\b[A-Z][A-Z0-9]{1,9}-\d+\b|#\d+\b)/g;

/**
 * Everything checkable in this outcome.
 *
 * Order matters only for readability of the result; a completion usually has one
 * kind and occasionally several.
 */
export function findEvidence(outcome: string): Evidence[] {
  const found: Evidence[] = [];
  const seen = new Set<string>();

  const collect = (re: RegExp, kind: EvidenceKind) => {
    for (const m of outcome.matchAll(re)) {
      const value = m[0];
      // A commit sha inside a URL is the same evidence twice.
      if (seen.has(value) || [...seen].some((s) => s.includes(value))) continue;
      seen.add(value);
      found.push({ kind, value });
    }
  };

  collect(URL, 'url');
  collect(FILE, 'file');
  collect(COMMIT, 'commit');
  collect(WORK_ITEM, 'workItem');
  return found;
}

/**
 * What to do about a completion carrying none.
 *
 * `warn` is the default and the right one for now. Refusing is stronger but
 * blocks legitimate completions of work that produces no artefact — a question
 * answered, an investigation that concluded "no, and here is why" — and an agent
 * that cannot complete such an item will either fabricate a sha or go silent,
 * both worse than an unverified completion that says so.
 */
export type EvidencePolicy = 'off' | 'warn' | 'refuse';

export const UNVERIFIED_LABEL = 'unverified';

export function evidenceWarning(outcome: string): string | null {
  if (findEvidence(outcome).length > 0) return null;
  return (
    'This completion cites nothing checkable — no commit, URL, file path or work item. ' +
    `It is recorded and labelled "${UNVERIFIED_LABEL}" so a human can tell it apart from ` +
    'a completion backed by evidence. If there is an artefact, add it as a comment.'
  );
}
