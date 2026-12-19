-- Provider API keys pasted in the dashboard, encrypted with AES-256-GCM under the Worker
-- secret PROVIDER_KEY_ENCRYPTION_KEY and bound to the account id. A D1 export alone does
-- not reveal a key: only its last 4 characters are stored in the clear, for display.
-- Accounts that still name a Worker secret (secret_ref) keep working; a stored key wins.
ALTER TABLE accounts ADD COLUMN secret_enc TEXT;
ALTER TABLE accounts ADD COLUMN secret_last4 TEXT;
-- What the provider reported when the key was saved (identity, targets, usage), JSON.
ALTER TABLE accounts ADD COLUMN provider_info TEXT;
