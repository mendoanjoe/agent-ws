-- Idempotent task creation: a client-generated request id per device, plus a
-- hash of the request it was first used for (reuse with another payload = 409).
ALTER TABLE tasks ADD COLUMN client_request_id TEXT;
ALTER TABLE tasks ADD COLUMN request_hash TEXT;
CREATE UNIQUE INDEX tasks_client_request ON tasks (device_id, client_request_id) WHERE client_request_id IS NOT NULL;

-- When the command was really handed to a runner or provider. NULL = never started:
-- a cancel or lease expiry before it charges nothing; after it, the estimate.
ALTER TABLE tasks ADD COLUMN started_at INTEGER;

-- The one device allowed to report `agent-ws doctor` results for a local-runner account.
ALTER TABLE accounts ADD COLUMN runner_device_id TEXT;
