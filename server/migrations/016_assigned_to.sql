-- Who the gateway put on the item when this lease was claimed.
--
-- Until now that was inferred: "the holder's own Plane user", read through a
-- join on agent_token. It is not always true. An approved takeover assigns the
-- item to the PERSON who approved it rather than to the agent executing it, and
-- for an agent with a Plane account of its own those are different users. Three
-- readers asked "is the name on this item ours?" by looking for the agent's
-- user, found the approver's instead, and concluded a human had intervened:
-- revoke.ts ended the lease within thirty seconds of the takeover it had just
-- been granted and labelled the item needs-human.
--
-- Recording the answer removes the inference. Null on leases claimed before
-- this existed and on agents with no Plane identity; readers fall back to the
-- token's user, which is what they all did before.
alter table lease add column if not exists assigned_to uuid;

comment on column lease.assigned_to is
  'The Plane user mirrorClaim assigned this item to. Usually the holder''s own; the approver''s on a takeover. Null = fall back to agent_token.plane_user_id.';
