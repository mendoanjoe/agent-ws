-- Bumped by every PATCH that changes what a verification depends on. A verify or
-- `agent-ws doctor` result is saved only if the version it read is still current.
ALTER TABLE accounts ADD COLUMN settings_version INTEGER NOT NULL DEFAULT 0;
