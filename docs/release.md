# Releasing agent-ws cloud (Worker + D1)

This file describes the plan; a human runs every command in it. Agents do not deploy,
apply remote migrations, push secrets or fill in the D1 id; see
[cloud.md → Deploy](cloud.md#deploy-by-a-human-not-run-by-agents).

## Gates

| Step | Risk | Allowed when |
|---|---|---|
| Push the branch and open a pull request | medium | after scope, diff, secrets and rollback have been checked |
| Deploy to staging | high | the reviewed SHA has a review without a blocker **and** green CI |
| Merge to `master` | high | same conditions as staging |
| Production release (including replacing an installed app) | high | explicit approval by the owner, given separately for production |

## The SHA that runs is the SHA that was reviewed

Deploy only from a clean tree at the approved commit. Record that commit as the
Worker version's tag.

```sh
git fetch origin && git checkout --detach <APPROVED_SHA>
test "$(git rev-parse HEAD)" = "<APPROVED_SHA>" && test -z "$(git status --porcelain --untracked-files=all)"
cd cloud
wrangler deploy --dry-run --outdir /tmp/agent-ws-bundle                 # bundle check, no upload
```

After a deploy, check what is live:

```sh
wrangler deployments status [-c <config>]   # the version id now serving 100%
wrangler versions view <version-id>         # its tag must be <APPROVED_SHA>
```

- The tag is set by whoever deploys. It proves the SHA only together with the checks
  above (detached at that SHA, clean tree), so keep their output in the deploy notes.
- Staging is the only evidence for the Cloudflare disconnect path. It must run exactly
  the approved SHA, checked this way, before that evidence counts.

## Deploy order (staging first, then production)

`wrangler.jsonc` ships with `database_id: "REPLACE_WITH_YOUR_D1_DATABASE_ID"`. A human
puts the real id in place for each environment; no agent fills it in. For staging, use
a separate Worker name and D1 database, e.g. a gitignored copy of the config passed with
`-c wrangler.staging.jsonc`. Secrets come only from Studio Vault through `sv push cf`;
nobody prints or pastes their values.

1. **Check the gates** and the SHA (section above).
2. **D1** (first time only): run `wrangler d1 create agent-ws-cloud`, then put its id in
   the config.
3. **Back up**: run `wrangler d1 export agent-ws-cloud --remote --output backup-$(date +%F).sql`
   and note the time for `wrangler d1 time-travel`.
4. **See what is pending**: run `wrangler d1 migrations list agent-ws-cloud --remote`.
   From a database at 0003 it lists `0004_settings_version.sql`; from 0004 it lists
   `0005_provider_keys.sql`.
5. **Migrate before the code**: `wrangler d1 migrations apply agent-ws-cloud --remote`.
   - The new code reads `accounts.settings_version`, so it must never run before 0004.
   - Applying 0004 under the old Worker is safe (evidence below).
   - 0005 only adds three nullable columns (`secret_enc`, `secret_last4`, `provider_info`).
     It is safe under the old Worker for the same reasons as 0004: named-column inserts,
     and `SELECT a.*` mapped by named fields.
6. **Secrets**: run `sv push cf -e <staging|production>`, only if `BOOTSTRAP_TOKEN`,
   `PROVIDER_KEY_ENCRYPTION_KEY` or an older account's provider key changed. The first
   deploy with 0005 needs `PROVIDER_KEY_ENCRYPTION_KEY` once (`sv gen PROVIDER_KEY_ENCRYPTION_KEY
   -e <env>`); without it the dashboard refuses to store keys (`503`) and older
   `secret_ref` accounts keep working. Never change it afterwards: stored keys would no
   longer decrypt (the accounts say so and need their key pasted again).
7. **Deploy**: `wrangler deploy --tag <APPROVED_SHA> --message "agent-ws <APPROVED_SHA>"`.
8. **Verify**:
   - `wrangler deployments status` and `wrangler versions view` show the tag;
   - `GET /api/v1/...` and the dashboard sign-in work;
   - `sv links set <env> https://<worker>`.

### Is migration 0004 safe under the old code?

Yes. `0004_settings_version.sql` only runs
`ALTER TABLE accounts ADD COLUMN settings_version INTEGER NOT NULL DEFAULT 0`.

- **`master` (`2b83339`)** contains no `cloud/` directory, so there is no Worker from
  `master` that the migration could affect.
- **The last pre-0004 Worker (`3cecc2d`)**:
  - It names its columns in every `INSERT INTO accounts`, so the default fills the new
    column.
  - It reads accounts with `SELECT a.*` and maps named fields only, so the extra column
    is ignored.
  - Checked: that commit's cloud tests were run against a schema with 0004 applied.
    Result: 67 pass, 8 skipped (e2e, no CLI binary), and 1 failure, the git-only
    hygiene test, which cannot run outside a git checkout.

## Rollback

| What | How | Undoes |
|---|---|---|
| Worker code | `wrangler deployments list` (or `wrangler versions list`), then `wrangler rollback <previous-version-id>` | the code only |
| First deploy (no earlier version) | remove the route, or disable the Worker in the dashboard | the traffic only; D1 keeps its data |
| Migration 0004 | none needed: the old code ignores the column. Do not drop it: D1 migrations have no down step, and a later redeploy needs it. | — |
| Migration 0005 | none needed: the old code ignores the columns. Accounts whose key was pasted in the dashboard have no `secret_ref`, so under the old code they show `needs_setup` until the new code is back (or a `secret_ref` is set). | — |
| Data | `wrangler d1 time-travel restore agent-ws-cloud --timestamp <before>`, or import the export from step 3 | **everything** written after that point, including good data; last resort only |

**After a code rollback:**

- **Data the new code wrote stays.** That includes settled charges (`spent_cents`),
  cancelled or failed tasks, released reservations, and `settings_version` bumps. A
  code rollback does not undo any of it.
- **In-flight tasks, reservations and leases** are rows in D1, so the old code keeps
  them. Running CLIs keep heartbeating. Leases expire and settle exactly as before (the
  estimate is charged once if the task had started). Managed calls already sent to a
  provider finish in the version that sent them.
- **CLIs from this release talking to an older Worker:**
  - A refused `never_ran` comes back as `409 CONFLICT` without `ALREADY_STARTED`, so the
    CLI does not retry the plain cancel.
  - Such a task is settled by lease expiry instead: charged its estimate once, the same
    amount, only later (up to 15 min).
- **Older CLIs talking to this Worker** keep working. They match the text "never_ran is
  refused", which the new message still contains.
- **Account settings edited under the old code** do not bump `settings_version`. Their
  status reset still happens there, so nothing breaks after rolling forward again.
