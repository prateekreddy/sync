import type { Pool } from './db.js';
import type { ProjectMode } from './modes.js';

/**
 * Switching a project between `full` and `annotate` (modes.ts).
 *
 * Going to annotate is the direction with something to clean up. A live lease
 * there has put an agent's name and an "In Progress" on the item, and once the
 * project is restricted the gateway may no longer write either back — so the
 * switch refuses while anything is held or still owed, and lists it. `force`
 * ends those leases first and waits for the gateway to put each item back as it
 * found it, then switches.
 *
 * The switch itself locks the lease table, and a claim checks the mode inside
 * its own statement (lease.ts), so a claim racing the switch either lands first
 * and is seen here, or lands after and is refused.
 */

const REASON =
  'An operator switched this project to be kept by hand, so agents may no longer hold work ' +
  'in it. Stop, and leave anything worth keeping as a comment or with the notes tool.';

interface Pending {
  work_item_id: string;
  holder: string;
  live: boolean;
}

async function pending(pool: Pool, projectId: string): Promise<Pending[]> {
  const { rows } = await pool.query<Pending>(
    `select work_item_id, holder, (state = 'held' and expires_at > now()) as live
       from lease
      where project_id = $1
        and ((state = 'held' and expires_at > now()) or pending_mirror is not null)`,
    [projectId],
  );
  return rows;
}

const describe = (rows: Pending[]) =>
  rows
    .map((r) => `${r.work_item_id} (${r.live ? `held by ${r.holder}` : 'board write still owed'})`)
    .join(', ');

export async function listProjectModes(
  pool: Pool,
): Promise<Array<{ projectId: string; mode: ProjectMode; changedAt: Date }>> {
  const { rows } = await pool.query<{ project_id: string; mode: ProjectMode; changed_at: Date }>(
    'select project_id, mode, changed_at from project_mode order by changed_at',
  );
  return rows.map((r) => ({ projectId: r.project_id, mode: r.mode, changedAt: r.changed_at }));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function setProjectMode(
  pool: Pool,
  opts: {
    projectId: string;
    mode: ProjectMode;
    force?: boolean;
    by?: string;
    log?: (line: string) => void;
    /** How long `force` waits for the gateway to put items back. */
    waitMs?: number;
    pollMs?: number;
  },
): Promise<string> {
  if (!UUID.test(opts.projectId)) {
    throw new Error(`"${opts.projectId}" is not a project uuid`);
  }
  const projectId = opts.projectId.toLowerCase();
  const say = opts.log ?? (() => {});

  const upsert = (client: Pick<Pool, 'query'>) =>
    client.query(
      `insert into project_mode (project_id, mode, changed_by) values ($1, $2, $3)
       on conflict (project_id) do update
          set mode = excluded.mode, changed_at = now(), changed_by = excluded.changed_by`,
      [projectId, opts.mode, opts.by ?? null],
    );

  const { rows: current } = await pool.query<{ mode: ProjectMode }>(
    'select mode from project_mode where project_id = $1',
    [projectId],
  );
  if ((current[0]?.mode ?? 'full') === opts.mode) return `already ${opts.mode}: ${projectId}`;

  if (opts.mode === 'full') {
    await upsert(pool);
    return `switched ${projectId} to full`;
  }

  let open = await pending(pool, projectId);
  if (open.length && !opts.force) {
    return (
      `refused: ${open.length} item(s) in ${projectId} are held or still owe a board write — ` +
      `${describe(open)}. Wait for them to finish, or re-run with --force to end them and put ` +
      `each item back as it was found.`
    );
  }

  if (open.some((r) => r.live)) {
    // Ended the way the expiry sweep ends one, with the write that puts the item
    // back queued on the row — so the gateway's own drain does it, as the
    // gateway, through the same code that restores whoever was assigned before.
    const { rowCount } = await pool.query(
      `update lease
          set state           = 'revoked',
              ended_at        = now(),
              expires_at      = now(),
              end_reason      = $2,
              mirrored        = false,
              pending_mirror  = jsonb_build_object(
                                  'kind', 'return',
                                  'projectId', project_id::text,
                                  'reason', $2::text,
                                  'holder', holder),
              mirror_attempts = 0,
              mirror_after    = now()
        where project_id = $1 and state = 'held' and expires_at > now()`,
      [projectId, REASON],
    );
    say(`ended ${rowCount ?? 0} lease(s); waiting for the gateway to put the items back`);
  }

  const deadline = Date.now() + (opts.waitMs ?? 180_000);
  open = await pending(pool, projectId);
  while (open.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 2_000));
    open = await pending(pool, projectId);
  }
  if (open.length) {
    return (
      `not switched: ${open.length} board write(s) in ${projectId} are still owed — ` +
      `${describe(open)}. The gateway's sweep makes them; check it is running, then run this again.`
    );
  }

  const client = await pool.connect();
  try {
    await client.query('begin');
    // Blocks claims until this commits; see the header.
    await client.query('lock table lease in share row exclusive mode');
    const late = (await pending(client as unknown as Pool, projectId)).filter((r) => r.live);
    if (late.length) {
      await client.query('rollback');
      return `not switched: claimed while switching — ${describe(late)}. Run this again.`;
    }
    await upsert(client);
    await client.query('commit');
  } catch (err) {
    await client.query('rollback').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  return `switched ${projectId} to annotate`;
}
