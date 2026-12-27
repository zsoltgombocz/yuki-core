-- Phases of nodes that existed before the move tables were set them from a
-- list of finished statuses, so an answered question or curiosity was
-- 'closed' where the code says 'done' (and an episode 'active' where the code
-- says 'done'). Recompute the phase of every node of a type with a move table
-- from its status, as the code does; archived and deleted stay closed.
UPDATE mind_nodes SET phase = CASE
    WHEN type = 'commitment' AND status IN ('open', 'in_progress') THEN 'active'
    WHEN type = 'commitment' AND status IN ('waiting') THEN 'waiting'
    WHEN type = 'commitment' AND status IN ('fulfilled', 'delivered') THEN 'done'
    WHEN type = 'commitment' AND status IN ('closed', 'dropped', 'merged') THEN 'closed'
    WHEN type = 'deliverable' AND status IN ('ready', 'offered') THEN 'active'
    WHEN type = 'deliverable' AND status IN ('delivered') THEN 'done'
    WHEN type = 'deliverable' AND status IN ('acknowledged', 'expired') THEN 'closed'
    WHEN type = 'situation' AND status IN ('upcoming') THEN 'waiting'
    WHEN type = 'situation' AND status IN ('ongoing') THEN 'active'
    WHEN type = 'situation' AND status IN ('ended') THEN 'done'
    WHEN type = 'situation' AND status IN ('closed') THEN 'closed'
    WHEN type = 'ask' AND status IN ('pending') THEN 'active'
    WHEN type = 'ask' AND status IN ('asked') THEN 'waiting'
    WHEN type = 'ask' AND status IN ('answered') THEN 'done'
    WHEN type = 'ask' AND status IN ('dropped') THEN 'closed'
    WHEN type = 'capability' AND status IN ('available', 'degraded') THEN 'active'
    WHEN type = 'capability' AND status IN ('missing') THEN 'waiting'
    WHEN type = 'gap' AND status IN ('observed') THEN 'active'
    WHEN type = 'gap' AND status IN ('raised') THEN 'waiting'
    WHEN type = 'gap' AND status IN ('resolved', 'wontfix') THEN 'closed'
    WHEN type = 'fact' AND status IN ('current') THEN 'active'
    WHEN type = 'fact' AND status IN ('superseded') THEN 'closed'
    WHEN type = 'impression' AND status IN ('current') THEN 'active'
    WHEN type = 'impression' AND status IN ('superseded') THEN 'closed'
    WHEN type = 'curiosity' AND status IN ('open', 'researching') THEN 'active'
    WHEN type = 'curiosity' AND status IN ('parked', 'needs_owner', 'needs_person') THEN 'waiting'
    WHEN type = 'curiosity' AND status IN ('answered') THEN 'done'
    WHEN type = 'curiosity' AND status IN ('dropped') THEN 'closed'
    WHEN type = 'result' AND status IN ('new') THEN 'active'
    WHEN type = 'result' AND status IN ('offered') THEN 'waiting'
    WHEN type = 'result' AND status IN ('no_audience', 'closed') THEN 'closed'
    WHEN type = 'episode' AND status IN ('recorded') THEN 'done'
    WHEN type = 'episode' AND status IN ('seen') THEN 'closed'
    WHEN type = 'person' AND status IN ('known') THEN 'active'
    WHEN status IN ('archived', 'deleted') THEN 'closed'
    ELSE phase
  END
WHERE type IN ('commitment', 'deliverable', 'situation', 'ask', 'capability', 'gap', 'fact',
  'impression', 'curiosity', 'result', 'episode', 'person');
