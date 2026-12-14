import type { Pool } from './db.js';
import { GatewayError } from './errors.js';

/**
 * `revoked` is separate from `released` on purpose. Both mean the lease is over,
 * but only one of them is news to the agent: `released` and `completed` are
 * endings it chose, while a revocation happened in Plane while it was working and
 * it has no way to know. The watch endpoint keys on exactly that difference.
 */
export type LeaseState = 'held' | 'released' | 'expired' | 'completed' | 'revoked';

export interface Lease {
  workItemId: string;
  projectId: string;
  holder: string;
  holderChain: string[];
  epoch: number;
  state: LeaseState;
  claimedAt: Date;
  expiresAt: Date;
  heartbeatAt: Date;
  /**
   * Which window claimed this, or null when the client did not say.
   *
   * Returned rather than kept internal because it was null on every lease for
   * weeks and nothing said so — it is exposed nowhere, so the only way to find
   * out was a query against the gateway's database. A field that is silently
   * always null is one nobody can notice is broken.
   */
  sessionId: string | null;
  /**
   * This claim was already held by the same session -- a re-sent request rather
   * than a new grant.
   *
   * Set only by `retryOf`, and never read back from the database, because it is a
   * fact about *this call* and not about the lease. The caller needs it to avoid
   * mirroring twice, which would put a second "Claimed" comment on an item a
   * human is reading.
   */
  retried?: boolean;
  /**
   * This claim took the item from a holder that was demonstrably still alive.
   *
   * A fact about *this call*, like `retried`, and never read back: the row it was
   * derived from is overwritten by the very statement that reports it.
   *
   * SYNC-73 asked for three things and delivered two. The third — "a lease that
   * expires while its holder is demonstrably alive is not silently recycled" —
   * was closed by prevention: the liveness monitor stops the expiry happening.
   * That holds only where the monitor can run. It needs jq, node or python3, and
   * it does not exist at all for a client that is not the plugin, so on those the
   * 2026-08-04 collision is reachable exactly as it was.
   *
   * The evidence was already being collected and thrown away. `authenticate`
   * stamps `agent_token.last_seen_at` on every call, so the gateway knows the
   * agent was alive; nothing correlated that with an expiry.
   */
  tookOverFrom?: { holder: string; lastSeenAt: string };
}

interface Row {
  work_item_id: string;
  project_id: string;
  holder: string;
  holder_chain: string[];
  epoch: number;
  state: LeaseState;
  claimed_at: Date;
  expires_at: Date;
  heartbeat_at: Date;
  session_id: string | null;
  /** The lease this claim displaced, captured before the upsert overwrote it. */
  prior_holder?: string | null;
  prior_expires_at?: Date | null;
  prior_seen_at?: Date | null;
}

const toLease = (r: Row): Lease => ({
  workItemId: r.work_item_id,
  projectId: r.project_id,
  holder: r.holder,
  holderChain: r.holder_chain,
  epoch: r.epoch,
  state: r.state,
  claimedAt: r.claimed_at,
  expiresAt: r.expires_at,
  heartbeatAt: r.heartbeat_at,
  sessionId: r.session_id,
});

const RETURNING =
  'work_item_id, project_id, holder, holder_chain, epoch, state, claimed_at, expires_at, heartbeat_at, session_id';

export interface ClaimOpts {
  workItemId: string;
  projectId: string;
  holder: string;
  holderChain?: string[];
  ttlSeconds: number;
  /**
   * The client session taking this lease.
   *
   * Agents authenticate as the human running them, so every window that person
   * opens resolves to the same `holder`. Without this the gateway cannot tell two
   * concurrent sessions apart, and activity in one would keep the other's lease
   * alive -- the exact failure this design removes, reintroduced by the identity
   * simplification. Null for clients that do not report one; those fall back to
   * holder-level behaviour, which is today's semantics.
   */
  sessionId?: string | null;
}

/**
 * Was the lease this claim displaced taken from an agent that was still working?
 *
 * The test is deliberately not "seen recently", which would need a window nobody
 * can pick well. It is: **the previous holder called the gateway after its own
 * lease had already expired**. An agent authenticating at 10:05 on a lease that
 * lapsed at 10:00 is not a dead agent whose work is free to recycle — it is an
 * agent that is alive, believes it still holds the item, and is about to collide
 * with whoever takes it. That is the 2026-08-04 failure exactly, and it needs no
 * threshold: `last_seen_at > expires_at` is the whole rule.
 *
 * Two exclusions, both necessary:
 *
 * - Taking back your OWN lapsed lease is not a collision, and without this it
 *   would fire every time: `authenticate` stamps last_seen_at at the start of
 *   the request, so for a self-reclaim the condition is true by construction.
 * - No prior holder at all means a first claim, not a takeover.
 *
 * The known blind spot is worth stating rather than hiding: last_seen_at is per
 * TOKEN, and two sessions sharing one token share a holder string, so this
 * cannot see one of them taking the other's work. Leases carry a session since
 * SYNC-87; a per-session last-seen would close it, and does not exist yet.
 */
function tookOverFromLive(
  row: Row,
  claimant: string,
): { holder: string; lastSeenAt: string } | undefined {
  const { prior_holder, prior_expires_at, prior_seen_at } = row;
  if (!prior_holder || prior_holder === claimant) return undefined;
  if (!prior_expires_at || !prior_seen_at) return undefined;
  if (prior_seen_at.getTime() <= prior_expires_at.getTime()) return undefined;
  return { holder: prior_holder, lastSeenAt: prior_seen_at.toISOString() };
}

/**
 * Take an exclusive, time-bounded lease on one work item.
 *
 * The whole of mutual exclusion is this single statement. It is atomic without a
 * transaction or an explicit lock: either the INSERT wins, or the ON CONFLICT
 * fires and the WHERE decides whether the existing lease may be taken over.
 *
 * Expiry is evaluated inside the predicate, so an abandoned lease becomes
 * claimable the instant it lapses. Nothing depends on the sweeper having run --
 * the sweeper exists only to tidy Plane's UI, never for correctness.
 *
 * Returns null when a live lease already exists. That is a normal outcome under
 * contention, not an error: the caller simply tries the next candidate.
 */
export async function claim(pool: Pool, opts: ClaimOpts): Promise<Lease | null> {
  const { rows } = await pool.query<Row>(
    // The displaced lease, read before it is overwritten.
    //
    // A CTE sees the snapshot as it was at the start of the statement, so this
    // reads the lease the upsert below is about to destroy — without a
    // transaction, a second round trip, or a window in which another claimant
    // could slip between the two. There is no other moment when both the old
    // holder and the new one exist.
    `with prior as (
       select l.holder      as prior_holder,
              l.expires_at  as prior_expires_at,
              -- holder is 'agent:' || agent_token.name; see auth.ts.
              ( select t.last_seen_at
                  from agent_token t
                 where 'agent:' || t.name = l.holder ) as prior_seen_at
         from lease l
        where l.work_item_id = $1
     ),
     taken as (
     insert into lease as l
       (work_item_id, project_id, holder, holder_chain, epoch, state, expires_at, session_id)
     -- Never in a project kept by hand (modes.ts). The route refuses first with
     -- a better message; this is what makes the refusal hold against an
     -- operator switching the project while the claim is in flight. The switch
     -- locks this table, so the two cannot interleave.
     select $1::uuid, $2::uuid, $3::text, $4::text[], 1, 'held',
            now() + make_interval(secs => $5::double precision), $6::text
      where not exists (select 1 from project_mode m
                         where m.project_id = $2::uuid and m.mode = 'annotate')
     on conflict (work_item_id) do update
        set holder       = excluded.holder,
            holder_chain = excluded.holder_chain,
            project_id   = excluded.project_id,
            session_id   = excluded.session_id,
            -- Cleared, not carried: the credential belongs to the session that
            -- held the lease, and a new claimant must not inherit the old
            -- monitor's ability to speak for this item. The previous session's
            -- next poll finds nothing, which is how it learns the work is gone.
            watch_sha256 = null,
            -- And its predecessor. Leaving that behind would let the session
            -- that just lost the item keep polling with a credential one
            -- rotation old -- which is the one case that must still read as
            -- "this is not yours".
            watch_prev_sha256 = null,
            watch_prev_at = null,
            -- Monotonic across steals, and never reset. This is what makes a
            -- late-waking previous holder detectable instead of destructive.
            epoch        = l.epoch + 1,
            state        = 'held',
            claimed_at   = now(),
            heartbeat_at = now(),
            expires_at   = excluded.expires_at,
            ended_at     = null,
            end_reason   = null,
            mirrored     = false,
            assigned_to  = null,
            expiry_count = case when l.state = 'expired'
                                then l.expiry_count else 0 end
      where l.state <> 'held' or l.expires_at <= now()
     returning ${RETURNING}
     )
     select taken.*, prior.prior_holder, prior.prior_expires_at, prior.prior_seen_at
       from taken left join prior on true`,
    [
      opts.workItemId,
      opts.projectId,
      opts.holder,
      opts.holderChain ?? [],
      opts.ttlSeconds,
      opts.sessionId ?? null,
    ],
  );
  if (rows[0]) {
    const lease = toLease(rows[0]);
    const from = tookOverFromLive(rows[0], opts.holder);
    if (from) lease.tookOverFrom = from;
    return lease;
  }

  // The statement above refused, which normally means somebody else holds it.
  // One case hiding in there is this caller's own lease: the 2026-07-28 MCP
  // revision dropped stream resumability, so a client whose connection breaks
  // mid-request re-issues it, and the honest answer to "did I get it?" is yes --
  // the claim landed, the reply is what was lost.
  //
  // Answered here rather than by widening the predicate above, so that the one
  // statement responsible for mutual exclusion keeps meaning exactly one thing.
  // This costs a round trip only on the path that was about to fail anyway, and
  // it stays correct when both copies of a retried request arrive at once: the
  // insert is still what decides, and the loser reads back the winner's row.
  return retryOf(pool, opts);
}

/**
 * Recognise a re-sent claim, and nothing else.
 *
 * The match is deliberately narrow, because the near-miss is dangerous. Agents
 * authenticate as the person running them, so `holder` is identical across every
 * window that person has open; matching on holder alone would let a second
 * session join the first one's lease with both believing they owned the item --
 * the collision this design exists to prevent, reintroduced as a convenience.
 *
 * So the session must be known and equal. A client that reports no session gets
 * today's behaviour, which is a refusal: degraded, never wrong. Treating null as
 * matching null would collapse every such client into one identity.
 */
async function retryOf(pool: Pool, opts: ClaimOpts): Promise<Lease | null> {
  if (!opts.sessionId) return null;
  const { rows } = await pool.query<Row>(
    `select ${RETURNING} from lease
      where work_item_id = $1
        and session_id   = $2
        and holder       = $3
        and state        = 'held'
        and expires_at   > now()`,
    [opts.workItemId, opts.sessionId, opts.holder],
  );
  // Returned exactly as it stands: same epoch, same claimed_at. Bumping the
  // epoch would invalidate work the agent has already done under it, and moving
  // claimed_at would push out the maximum-hold ceiling, so an agent that retried
  // often enough could hold an item indefinitely.
  return rows[0] ? { ...toLease(rows[0]), retried: true } : null;
}

/**
 * Undo a claim whose mirror into Plane failed.
 *
 * The claim is only useful if a human can see it. An agent holding a lease that
 * Plane shows as free is the communication gap this project exists to close: the
 * board says the work is available, someone picks it up, and two people do it.
 * So when the write to Plane fails the lease is given back rather than kept.
 *
 * Guarded on holder and epoch so this can only ever retract the claim it was
 * asked about. Without that, a rollback arriving late -- after the lease had
 * lapsed and been taken by somebody else -- would release the new holder's lease
 * out from under them.
 *
 * `mirrored` is left true on purpose. It means "Plane is up to date with this
 * lease", and it is: the claim never reached Plane and the lease is now over, so
 * Plane showing nothing is correct. Marking it false would queue a pointless
 * retry to undo a write that never happened.
 */
export async function rollbackClaim(
  pool: Pool,
  opts: { workItemId: string; holder: string; epoch: number },
): Promise<boolean> {
  const { rowCount } = await pool.query(
    `update lease
        set state        = 'released',
            ended_at     = now(),
            expires_at   = now(),
            end_reason   = 'claim rolled back: Plane would not accept the write',
            mirrored     = true,
            watch_sha256 = null
      where work_item_id = $1 and holder = $2 and epoch = $3 and state = 'held'`,
    [opts.workItemId, opts.holder, opts.epoch],
  );
  return (rowCount ?? 0) > 0;
}

/**
 * Try candidates in order and return the first successfully claimed.
 *
 * Deliberately a loop of atomic single-item claims rather than one clever
 * statement. Each attempt is independently correct, so contention degrades into
 * "try the next one" rather than into a subtle locking bug. Candidate lists are
 * small; clarity is worth more here than saving a round trip.
 */
export async function claimFirstOf(
  pool: Pool,
  candidates: Array<{ workItemId: string; projectId: string }>,
  opts: { holder: string; holderChain?: string[]; ttlSeconds: number },
): Promise<Lease | null> {
  for (const c of candidates) {
    const lease = await claim(pool, {
      workItemId: c.workItemId,
      projectId: c.projectId,
      holder: opts.holder,
      ...(opts.holderChain ? { holderChain: opts.holderChain } : {}),
      ttlSeconds: opts.ttlSeconds,
    });
    if (lease) return lease;
  }
  return null;
}

/**
 * Turn a failed epoch-guarded write into an error the agent can act on.
 *
 * Order matters. The epoch check comes first because it is the most consequential
 * outcome: it means the item was reclaimed while this agent was away, so whatever
 * the agent computed is derived from stale state and must be discarded rather
 * than written anywhere.
 */
async function explainFailure(
  pool: Pool,
  workItemId: string,
  holder: string,
  epoch: number,
): Promise<never> {
  // `end_reason` beyond the usual set: a revocation's reason is a human's action
  // described in their terms, and paraphrasing it here would lose the only part
  // the agent can act on.
  const { rows } = await pool.query<Row & { end_reason: string | null }>(
    `select ${RETURNING}, end_reason from lease where work_item_id = $1`,
    [workItemId],
  );
  const row = rows[0];
  if (!row) throw new GatewayError('NOT_FOUND', `No lease for work item ${workItemId}`, { workItemId });

  if (row.epoch > epoch) {
    throw new GatewayError(
      'STALE_EPOCH',
      `Lease was reclaimed: you hold epoch ${epoch}, current is ${row.epoch}`,
      { workItemId, yourEpoch: epoch, currentEpoch: row.epoch, currentHolder: row.holder },
    );
  }
  if (row.holder !== holder) {
    throw new GatewayError('NOT_HOLDER', `Work item ${workItemId} is held by ${row.holder}`, {
      workItemId,
      currentHolder: row.holder,
    });
  }
  // Before the expiry branch, because that one says "claim it again" and here
  // that is precisely the wrong move: a person decided this is not the agent's
  // work, and re-claiming would undo their decision. The reason carries their
  // action rather than our summary of it.
  if (row.state === 'revoked') {
    throw new GatewayError(
      'REVOKED',
      row.end_reason ?? 'This item was taken back in Plane while you held it.',
      { workItemId, state: row.state },
    );
  }

  // Distinguish "your lease lapsed, claim it again" from "this lease is finished,
  // there is nothing more to do here" — the recovery advice is opposite.
  if (row.state === 'completed' || row.state === 'released') {
    throw new GatewayError('LEASE_ENDED', `Lease was already ${row.state}`, {
      workItemId,
      state: row.state,
    });
  }
  if (row.state !== 'held') {
    throw new GatewayError('LEASE_EXPIRED', `Lease is ${row.state}, not held`, {
      workItemId,
      state: row.state,
    });
  }
  if (row.expires_at.getTime() <= Date.now()) {
    throw new GatewayError('LEASE_EXPIRED', `Lease expired at ${row.expires_at.toISOString()}`, {
      workItemId,
      expiredAt: row.expires_at,
    });
  }
  // Epoch ahead of the stored value means the caller invented one.
  throw new GatewayError('INVALID', `Epoch ${epoch} does not match ${row.epoch}`, {
    workItemId,
    currentEpoch: row.epoch,
  });
}

/** Extend a live lease. Fails rather than silently reviving an expired one. */
export async function heartbeat(
  pool: Pool,
  args: { workItemId: string; holder: string; epoch: number; ttlSeconds: number },
): Promise<Lease> {
  const { rows } = await pool.query<Row>(
    `update lease
        set heartbeat_at = now(),
            expires_at   = now() + make_interval(secs => $4)
      where work_item_id = $1
        and holder       = $2
        and epoch        = $3
        and state        = 'held'
        -- An expired lease must not be revivable: the item may already belong to
        -- someone else, and reviving it would create two live holders.
        and expires_at   > now()
     returning ${RETURNING}`,
    [args.workItemId, args.holder, args.epoch, args.ttlSeconds],
  );
  return rows[0] ? toLease(rows[0]) : explainFailure(pool, args.workItemId, args.holder, args.epoch);
}

async function end(
  pool: Pool,
  state: Extract<LeaseState, 'released' | 'completed'>,
  args: { workItemId: string; holder: string; epoch: number; reason?: string },
): Promise<Lease> {
  const { rows } = await pool.query<Row>(
    `update lease
        set state      = $4,
            ended_at   = now(),
            end_reason = $5,
            -- Released and completed leases are immediately re-claimable, so an
            -- item handed back does not sit idle until its TTL runs out.
            expires_at = now(),
            mirrored   = false
      where work_item_id = $1
        and holder       = $2
        and epoch        = $3
        and state        = 'held'
     returning ${RETURNING}`,
    [args.workItemId, args.holder, args.epoch, state, args.reason ?? null],
  );
  return rows[0] ? toLease(rows[0]) : explainFailure(pool, args.workItemId, args.holder, args.epoch);
}

/** Hand the item back to the pool. */
export const release = (
  pool: Pool,
  args: { workItemId: string; holder: string; epoch: number; reason?: string },
) => end(pool, 'released', args);

/** Terminal: the agent finished the work. */
export const complete = (
  pool: Pool,
  args: { workItemId: string; holder: string; epoch: number; reason?: string },
) => end(pool, 'completed', args);

/**
 * Who holds these items right now, by work item id. Absent means nobody.
 *
 * "Live" is `state = 'held' and expires_at > now()`, and that predicate belongs
 * in exactly one place. It was written inline in the view builder and was about
 * to be written a third time; a lease that one caller counts as live and another
 * does not is two agents believing different things about the same item, which is
 * the one failure this table exists to prevent.
 *
 * Pass no ids for every live lease — what the view builder wants — or a list to
 * scope it.
 */
export async function liveHolders(
  pool: Pool,
  workItemIds?: string[],
): Promise<Map<string, { holder: string; expiresAt: Date; sessionId: string | null }>> {
  const scoped = workItemIds !== undefined;
  if (scoped && workItemIds.length === 0) return new Map();

  const { rows } = await pool.query<{
    work_item_id: string;
    holder: string;
    expires_at: Date;
    session_id: string | null;
  }>(
    `select work_item_id, holder, expires_at, session_id from lease
      where state = 'held' and expires_at > now()
      ${scoped ? 'and work_item_id = any($1::uuid[])' : ''}`,
    scoped ? [workItemIds] : [],
  );
  return new Map(
    rows.map((r) => [
      r.work_item_id,
      { holder: r.holder, expiresAt: r.expires_at, sessionId: r.session_id },
    ]),
  );
}

/** What this agent currently holds — used when an agent restarts mid-task. */
export async function heldBy(pool: Pool, holder: string): Promise<Lease[]> {
  const { rows } = await pool.query<Row>(
    `select ${RETURNING} from lease
      where holder = $1 and state = 'held' and expires_at > now()
      order by claimed_at`,
    [holder],
  );
  return rows.map(toLease);
}

/**
 * How far back "what I was just working on" reaches.
 *
 * Four hours: long enough to survive a compaction, a restart, or a stretch of
 * conversation with no tool calls in it, and short enough that yesterday's work
 * is not offered as the source of today's note. Provenance is a claim about a
 * session, and this is roughly how long a session lasts.
 */
export const RECENT_WORK_MS = 4 * 60 * 60 * 1000;

export interface RecentWork {
  workItemId: string;
  /** True when the lease is still live, so the guess is a fact rather than a memory. */
  live: boolean;
  /**
   * True when the caller's own session took this lease.
   *
   * False means the row belongs to the same agent IDENTITY but a different
   * session — two agents authenticating as `agent:dev2/worker-1`, or the same
   * agent before a restart. The gateway cannot tell those apart, and the
   * difference decides whether "what this agent was doing" is a statement about
   * the caller at all. Always false when the caller sent no session id, because
   * an unknown session cannot be claimed to match.
   */
  mine: boolean;
}

/**
 * The item this agent was most likely looking at, live lease or not.
 *
 * Every lease this gateway has ever granted is still a row — `work_item_id` is
 * the primary key and completing sets `ended_at` rather than deleting — so "what
 * was this agent doing an hour ago" is already recorded and was simply never
 * asked. That matters because the dominant way work gets noticed here is a design
 * session holding nothing at all, which the held-lease-only rule could never
 * answer for.
 *
 * Ordered by session first, then liveness, then recency. Session before liveness
 * deliberately: agents authenticate as the human running them, so two windows
 * open at once share a `holder`, and a live lease in the *other* conversation is
 * a worse answer than a finished one in this conversation. A capture is a note
 * about the session it was written in.
 *
 * Revoked leases are excluded. Somebody decided that work was not this agent's,
 * and hanging fresh notes off it argues with them.
 */
export async function lastWorkedOn(
  pool: Pool,
  opts: { holder: string; projectId: string; sessionId?: string | null; withinMs?: number },
): Promise<RecentWork | null> {
  const { rows } = await pool.query<{ work_item_id: string; live: boolean; mine: boolean }>(
    `select work_item_id,
            (state = 'held' and expires_at > now()) as live,
            -- Whether this lease could be the caller's own session's work.
            --
            -- False ONLY when both sessions are known and they differ — positive
            -- evidence that another session sharing this agent identity took it.
            -- Absence of evidence is not mismatch: a caller that sends no session
            -- (a client that cannot set headers) and a lease claimed before
            -- sessions existed both read as "cannot tell", and declining there
            -- would remove a working inference to guard against nothing
            -- detectable. The ordering below prefers a match; this reports
            -- whether one was actually found. See PLANE-8.
            not ($4::text is not null and session_id is not null and session_id <> $4) as mine
       from lease
      where holder = $1
        and project_id = $2
        and state <> 'revoked'
        and ( (state = 'held' and expires_at > now())
              or coalesce(ended_at, heartbeat_at) > now() - make_interval(secs => $3) )
      order by ($4::text is not null and session_id = $4) desc,
               (state = 'held' and expires_at > now()) desc,
               coalesce(ended_at, heartbeat_at) desc
      limit 1`,
    [opts.holder, opts.projectId, (opts.withinMs ?? RECENT_WORK_MS) / 1000, opts.sessionId ?? null],
  );
  const row = rows[0];
  return row ? { workItemId: row.work_item_id, live: row.live, mine: row.mine } : null;
}

/**
 * A lease shorter than this proves nothing about the monitor.
 *
 * It polls every two minutes by default, so work that started and finished
 * inside one interval is expected to show no poll at all.
 */
const POLL_PROOF_MS = 6 * 60_000;

/**
 * Whether this agent's liveness monitor is running.
 *
 * This is here because the whole chain was broken for weeks and every part of it
 * reported success — the hook matcher never matched, so no credential was ever
 * written, so nothing ever polled, and the only symptom was leases quietly
 * lapsing an hour later looking like unrelated bad luck. A guard nobody knows is
 * off is worse than no guard, and the gateway is the one participant that can
 * see the absence.
 *
 * It used to INFER this from `heartbeat_at > claimed_at` on the lease table, and
 * that was wrong in both directions:
 *
 * - `claim` upserts the lease row and resets both columns, so the evidence was a
 *   snapshot of the current claim rather than history — and claiming an item
 *   erased the proof for the item most likely to carry it, the one held longest.
 *   The claim destroyed the record, then asked whether the record existed.
 * - The push fence and the resume report poll the same endpoint and move
 *   `heartbeat_at` identically, so it detected "something polled". A session
 *   whose monitor was dead while its hooks fired looked perfectly healthy — and
 *   on 2026-08-10 exactly that session existed, with the monitor latched in a
 *   900s backoff.
 *
 * Now it reads a fact the monitor records about itself (migration 013), on
 * `agent_token`, where no claim can overwrite it.
 *
 * The remaining trap, and it caught the first version of this: the monitor only
 * polls when it HAS a credential. No lease, no watch file, no request — that is
 * what makes it free to run always. So "seen in the last N minutes" ages exactly
 * like a dead monitor whenever an agent is simply idle, and the warning then
 * fires on the first claim after any quiet spell, which is the commonest claim
 * there is.
 *
 * So the monitor is judged only over windows where it had something to poll, and
 * a qualifying lease IS such a window: it was heard from at some point after a
 * long-held lease began, or it was not. A dead monitor never satisfies that. An
 * idle agent always does, because its last poll came after its last long lease
 * started — and no timeout constant is needed, which is the real tell that this
 * is the right question.
 *
 * `known` still gates on the lease table, and deliberately: an agent that has
 * never held anything long enough for a poll to be expected gets silence rather
 * than a warning on its very first claim.
 */
export async function monitorSeen(
  pool: Pool,
  holder: string,
): Promise<{ known: boolean; polled: boolean }> {
  const { rows } = await pool.query<{ total: string; polled: boolean }>(
    `select count(*)::text as total,
            -- Was the monitor heard from after any of these leases began?
            --
            -- Per lease rather than against the clock, which is what keeps an
            -- idle agent out of it: no lease means no credential means no poll,
            -- so a wall-clock staleness test reads "idle" and "dead" the same.
            coalesce(bool_or(l.claimed_at < t.monitor_seen_at), false) as polled
       from lease l
       -- A scalar-free join, but LEFT so a holder with no token row still gets
       -- an honest count. monitor_seen_at is then null, the comparison is null,
       -- and bool_or coalesces to false -- erring toward warning, which is the
       -- safe direction for a guard.
       left join agent_token t on 'agent:' || t.name = l.holder
      where l.holder = $1
        and l.claimed_at > now() - interval '7 days'
        -- Elapsed time, not the TTL. Using expires_at counted a lease claimed one
        -- second ago as ten minutes old, so every agent's first claim warned that
        -- its monitor was missing before the monitor had had a chance to poll.
        and coalesce(l.ended_at, now()) - l.claimed_at > make_interval(secs => $2)`,
    [holder, POLL_PROOF_MS / 1000],
  );
  const total = Number(rows[0]?.total ?? 0);
  return { known: total > 0, polled: rows[0]?.polled ?? false };
}

/**
 * Mark lapsed leases expired so the Plane-side mirror can be repaired.
 *
 * Correctness never depends on this running -- `claim` already treats a lapsed
 * lease as available. This exists so a dead agent's item does not sit in Plane
 * showing "In Progress" with an assignee that is never coming back.
 */
export interface LeaseRecord {
  workItemId: string;
  /** Claims ever made on this item. Monotonic, never reset, survives release. */
  claims: number;
  /** How many of those ended by lapsing rather than by an agent finishing. */
  expiries: number;
  state: string;
  holder: string | null;
  holderChain: string[];
  claimedAt: string | null;
  heartbeatAt: string | null;
  expiresAt: string | null;
  endedAt: string | null;
  endReason: string | null;
}

/**
 * What the lease knows about this item's past.
 *
 * A fold, not an event log. `lease` is one row per work item, upserted in place,
 * so prior holders and per-claim timings do not exist anywhere — `epoch` and
 * `expiry_count` are counters that survived the overwrites. That is enough for
 * the question worth asking before claiming ("has this killed agents before, and
 * how did the last attempt end?") and not enough for a timeline.
 *
 * Recording real events would mean writing on the claim path, and claim is
 * deliberately one atomic statement with no transaction — the foundation the
 * whole system rests on. Adding a second write there is a decision worth taking
 * on its own, not a side effect of wanting a report.
 */
export async function record(pool: Pool, workItemId: string): Promise<LeaseRecord | null> {
  const { rows } = await pool.query<{
    work_item_id: string;
    epoch: string;
    expiry_count: number;
    state: string;
    holder: string;
    holder_chain: string[];
    claimed_at: Date;
    heartbeat_at: Date;
    expires_at: Date;
    ended_at: Date | null;
    end_reason: string | null;
  }>(
    `select work_item_id, epoch, expiry_count, state, holder, holder_chain,
            claimed_at, heartbeat_at, expires_at, ended_at, end_reason
       from lease where work_item_id = $1`,
    [workItemId],
  );

  const r = rows[0];
  // No row means nobody has ever claimed it — a fact, not an error, and a
  // different answer from "claimed once and released".
  if (!r) return null;

  const iso = (d: Date | null) => (d ? d.toISOString() : null);
  return {
    workItemId: r.work_item_id,
    claims: Number(r.epoch),
    expiries: r.expiry_count,
    state: r.state,
    holder: r.holder,
    holderChain: r.holder_chain,
    claimedAt: iso(r.claimed_at),
    heartbeatAt: iso(r.heartbeat_at),
    expiresAt: iso(r.expires_at),
    endedAt: iso(r.ended_at),
    endReason: r.end_reason,
  };
}

/**
 * The reason recorded when a lease lapsed under an agent that was still calling.
 *
 * Distinct from the ordinary one on purpose. "No heartbeat" describes a dead
 * agent and is what a human reads as "fine, it went away". This says the
 * opposite happened, and it is the difference between an item that is free and
 * one that two agents are about to work at once. It reaches Plane through the
 * mirrored return, which is where somebody actually looks.
 */
export const EXPIRED_WHILE_ALIVE =
  'lease expired while its holder was still calling the gateway — its liveness monitor is probably not running';

export async function sweepExpired(pool: Pool): Promise<Lease[]> {
  const { rows } = await pool.query<Row>(
    `update lease
        set state        = 'expired',
            ended_at     = now(),
            -- Same rule as a takeover: alive AFTER the lease was gone. See
            -- tookOverFromLive. Recorded here as well so the fact survives even
            -- when nobody claims the item afterwards -- otherwise the only
            -- record of it is a warning to a claimant who may never arrive.
            end_reason   = case
              when ( select t.last_seen_at
                       from agent_token t
                      where 'agent:' || t.name = lease.holder ) > lease.expires_at
              then $1
              else 'lease expired: no heartbeat'
            end,
            expiry_count = expiry_count + 1,
            mirrored     = false
      where state = 'held' and expires_at <= now()
     returning ${RETURNING}`,
    [EXPIRED_WHILE_ALIVE],
  );
  return rows.map(toLease);
}
