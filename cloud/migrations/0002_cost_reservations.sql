-- Cost upper bounds reserved with each concurrency slot, so a cost cap is
-- checked against spent + in-flight reservations + the new estimate atomically.
ALTER TABLE resources ADD COLUMN reserved_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE tasks ADD COLUMN estimated_cost_cents INTEGER;
