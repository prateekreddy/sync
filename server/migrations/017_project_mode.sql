-- How much of a project agents may change.
--
-- Some Plane projects are kept by hand. Agents may help there -- comment on an
-- item, move its state, keep a notes block at the foot of its description -- but
-- nothing that adds to the board: no new items, no labels, no relations, no
-- assignees, and none of the gateway's own bookkeeping (claim comments, the
-- review sweep's work items, an "In Review" state it creates).
--
-- A project with no row is 'full', so an existing install changes nothing until
-- an operator runs `cli project-mode <project> annotate`.
--
-- Read on every gateway write to Plane and never cached in a process: replicas
-- share this table, and a mode that one process believed for a minute after the
-- operator changed it would be the restriction failing open.
create table if not exists project_mode (
  project_id  uuid primary key,
  mode        text not null check (mode in ('full', 'annotate')),
  changed_at  timestamptz not null default now(),
  changed_by  text
);

comment on table project_mode is
  'Per-project restriction on what agents may change. No row = full.';
