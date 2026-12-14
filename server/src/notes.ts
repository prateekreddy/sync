import type { Actor } from './auth.js';
import type { Pool } from './db.js';
import { escapeHtml } from './html.js';
import { withItemLock } from './itemlock.js';
import { splitNotes, withNotes } from './modes.js';
import type { PlaneClient } from './plane.js';
import { readableId } from './view.js';

/**
 * The agents' block at the foot of a work item's description.
 *
 * Exists for projects people keep by hand (modes.ts), where an agent may not
 * rewrite a description but has things worth leaving on the item — what it
 * found, what it changed, what is left. Everything above the block is a
 * person's and is written back byte for byte; only the block is the agents'.
 *
 * Read-modify-write under the item's lock, so two agents writing notes queue
 * rather than one losing the other's entry. That lock is the gateway's: it does
 * not reach a person editing in Plane's UI at the same moment, and Plane CE
 * offers no precondition on update — the window is the time between one read
 * and one write.
 */
export interface NotesInput {
  projectId: string;
  workItemId: string;
  text: string;
  /** Rewrite the whole block instead of adding an entry to it. */
  replace?: boolean | undefined;
}

export interface NotesResult {
  workItemId: string;
  readableId: string;
  replaced: boolean;
  /** Entries in the block after this write, so the caller can see it landed. */
  entries: number;
}

const ENTRY_HEAD = /<p><strong>[^<]*·[^<]*<\/strong><\/p>/g;

/** One entry: who and when, then the text as paragraphs. */
export function renderEntry(actor: Pick<Actor, 'holder'>, text: string, at = new Date()): string {
  const who = actor.holder.replace(/^agent:/, '');
  const when = at.toISOString().slice(0, 16).replace('T', ' ');
  const paras = text
    .trim()
    .split(/\n\s*\n/)
    .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, '<br>')}</p>`)
    .join('');
  return `<p><strong>${escapeHtml(who)} · ${when} UTC</strong></p>${paras}`;
}

export async function writeNotes(
  plane: PlaneClient,
  pool: Pool,
  actor: Actor,
  input: NotesInput,
): Promise<NotesResult> {
  return withItemLock(pool, input.workItemId, async () => {
    const item = await plane.getWorkItem(input.projectId, input.workItemId);
    const html = withNotes(item.description_html ?? '', renderEntry(actor, input.text), input.replace === true);
    await plane.writeNotes(input.projectId, item.id, html);
    const block = splitNotes(html).notes ?? '';
    return {
      workItemId: item.id,
      readableId: readableId(item.sequence_id, plane.identifierFor(input.projectId)),
      replaced: input.replace === true,
      entries: (block.match(ENTRY_HEAD) ?? []).length,
    };
  });
}
