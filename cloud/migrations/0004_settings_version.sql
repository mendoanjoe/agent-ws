-- Bumped by every account PATCH. A dashboard Edit that sends an older one is refused. A verify or
-- `agent-ws doctor` result is saved only if the version it read is still current.
ALTER TABLE accounts ADD COLUMN settings_version INTEGER NOT NULL DEFAULT 0;
