# Apps Script Continuous Deployment (`deploy-gas.yml`)

`.github/workflows/deploy-gas.yml` pushes verified Apps Script code to Google with `clasp push --force`, the same command `deploy.sh` runs locally. It never creates new script projects; a new project is still created once locally with `./deploy.sh`, and its `.clasp.json` is committed.

## When it runs

| Trigger | What is deployed |
| :--- | :--- |
| **CI Pipeline** finishes with `success` for a **push to `main`** (`workflow_run`) | The exact commit CI tested (`workflow_run.head_sha`), limited to directories changed since the previous deployed commit |
| **Run workflow** button (`workflow_dispatch`) on `main` | `all` (default), `core` (SparkCore only) or one `projects/<name>` directory, at the tip of `main`. Refused unless a CI run for that commit has passed |

CI runs for pull requests, other branches, `repository_dispatch` or manual CI runs never deploy.

### Quality gates

Nothing is pushed unless every quality gate on the commit has passed. Before it reads any secret, the job checks every check run (latest attempt of each) and every commit status on the commit through the API (`checks: read`, `statuses: read`):

- Each must end as `success`, `neutral` or `skipped`. A `failure`, `cancelled`, `timed_out`, `action_required` or any other result stops the deploy.
- Checks that are still running (for example another workflow, or a check from an app) are awaited for up to 10 minutes; if they have not finished by then, the deploy stops.
- Four check runs are ignored by exact name: the deploy job itself, the Drive projection job (`project-drive.yml`), and the housekeeping jobs `update` (`update-pr-branches.yml`) and `triage` (`issue-triage.yml`), which also run on `main` but are not quality gates. The deploy and projection jobs both wait on these gates, so each must ignore the other; if you add another job that runs `scripts/gas_deploy_ci.sh gates`, add its name to `GATES_IGNORE_CHECK` in each of these workflows. If no checks were reported, or the API cannot be read, the deploy stops.

This covers every job in **CI Pipeline** and any other workflow or app check added later, not only the run that triggered the deploy. Re-run the deploy after fixing or re-running a failed check. Only one deploy runs at a time (`concurrency: deploy-gas`); a queued deploy waits instead of cancelling the running one. GitHub keeps only one queued run per group, so a newer queued deploy (manual or after CI) replaces an older queued one. If a manual deploy you started disappears, start it again after the running deploy ends.

### How changed directories are detected

The workflow names each deploy run `Deploy GAS @ <sha>`. On the next CI success it reads the most recent *successful* deploy run through the Actions API (`actions: read`) and runs `git diff --name-only <that sha> <head>` on a full-history checkout.

- Using the previous deployed commit instead of only the push's own range means commits are not lost when CI cancels an earlier run (`cancel-in-progress` in `ci.yml`) or when a deploy fails: the next successful deploy includes them.
- The workflow reads up to 1,000 successful runs to find the last `Deploy GAS @` title. If it cannot read them, it logs a warning and diffs against the head commit's first parent only.
- If there is no earlier successful deploy (first run) or that commit is no longer an ancestor of `main` (history rewrite), the workflow diffs against the head commit's first parent and logs a warning. Run a manual `all` deploy if you need a full resync.
- If the commit being deployed is already contained in the last deployed commit (an older CI run finished late), nothing is pushed, so an older commit never overwrites a newer one.

### Order

`core/` (SparkCore) is pushed first whenever anything under `core/` changed, then each changed `projects/<name>/`. Every consumer links SparkCore with `"developmentMode": true` in its `appsscript.json`, so consumers run the library's latest pushed code (HEAD) and a `clasp push` is enough; no `clasp version` or deployment is created, matching `deploy.sh`. If the SparkCore push fails, consumer projects are not pushed in that run, because they may depend on the new library code. Because of `developmentMode`, a successful SparkCore push is live in every consumer at once, even if a consumer push in the same run then fails; fix and re-run the deploy to bring them back in step.

`clasp push --force` replaces every file in the remote script project. Edits made in the Apps Script browser editor are lost on the next deploy, so make changes in Git.

The job writes a per-target table (pushed, failed, skipped) to the run's summary page and fails if any target failed.

The logic lives in `scripts/gas_deploy_ci.sh` (`gates`, `targets` and `push` subcommands) and is covered by `test/deploy_workflow.test.ts`.

## One-time setup: the `CLASPRC_JSON` secret

The workflow writes the secret to `~/.clasprc.json` (mode `600`, never printed) and deletes it when the job ends. Create it from a credential file used only by CI, so signing in or out of clasp on your own machine does not affect it.

1. Make sure the Apps Script API is turned on for the Google account that owns the scripts: <https://script.google.com/home/usersettings>.
2. On a trusted machine, from the repository root, sign in to a throwaway credentials folder:

   ```bash
   CI_AUTH_DIR="$(mktemp -d)"
   bunx @google/clasp --auth "$CI_AUTH_DIR/.clasprc.json" login
   ```

   *(No `bun install` required. If your local Bun is older than `bun.lock`'s `lockfileVersion`, run `bun upgrade` separately.)*

   Sign in with the account that owns SparkCore and the bound scripts. The file must contain `tokens.default.refresh_token`.
3. Store it as a repository secret without printing it, then delete the local copy:

   ```bash
   gh secret set CLASPRC_JSON --repo wryenmeek/gemini-spark-automations < "$CI_AUTH_DIR/.clasprc.json"
   rm -rf "$CI_AUTH_DIR"
   ```

4. Verify: **Actions → Deploy Apps Script → Run workflow**, pick `core` (or one project), and check the summary table shows `✅ pushed`.

If the secret is missing or empty the job stops with `Repository secret CLASPRC_JSON is missing or empty`, but only when there is something to push.

## Token refresh and rotation SOP

clasp refreshes the short-lived access token on every run from the stored refresh token, so nothing needs updating while the refresh token stays valid. Google can revoke it, for example when:

- the account's password changes, or the user removes clasp's access at <https://myaccount.google.com/permissions>;
- it goes unused for about six months;
- the same account has issued too many refresh tokens for the same OAuth client (Google keeps a limited number of live tokens per client and revokes the oldest), which can happen after many `clasp login` runs;
- a custom OAuth client (`clasp login --creds`) is in *Testing* publishing status, which makes refresh tokens expire after 7 days. Use clasp's built-in client for CI, or publish the custom client.

**Symptom:** the push step fails with `invalid_grant`, `Token has been expired or revoked`, or a 401 from `script.googleapis.com`.

**Fix:**

1. Repeat steps 2–3 of the setup above to create a new credential file and overwrite `CLASPRC_JSON`.
2. Re-run the failed deploy (**Re-run jobs**) or start a manual `all` deploy.
3. Optional, after a suspected leak: remove the old grant at <https://myaccount.google.com/permissions> before creating the new one.

Rotate the secret whenever someone with access to it leaves, after any suspected exposure, and otherwise at least yearly.

## Drive & Control Plane Projection Credentials (`DRIVE_SYNC_CREDENTIALS_JSON`)

`.github/workflows/project-drive.yml` runs `scripts/project_drive_docs.py` after **CI Pipeline** passes on `main` (and on manual `workflow_dispatch`) to project Git docs and static `Pipeline_Registry` metadata into Google Drive and `Automation_Control_Plane`. It uses the same [quality gates](#quality-gates) as the deploy, and does not wait for the deploy to finish.

### One-time setup

1. Create a dedicated OAuth 2.0 refresh-token credential isolated from personal workstation sessions with least-privilege scopes:
   - `https://www.googleapis.com/auth/drive` (required for in-place content and `description` updates on existing Drive files)
   - `https://www.googleapis.com/auth/spreadsheets` (required for updating static metadata columns in `Pipeline_Registry`)
   The JSON file must contain top-level `client_id`, `client_secret`, and `refresh_token` string fields (plus optional `token_uri`, defaulting to `https://oauth2.googleapis.com/token`).
2. Store the JSON credential as the `DRIVE_SYNC_CREDENTIALS_JSON` repository secret (and store the target spreadsheet ID in `CONTROL_PLANE_SHEET_ID`):

   ```bash
   gh secret set DRIVE_SYNC_CREDENTIALS_JSON --repo wryenmeek/gemini-spark-automations < /path/to/drive-sync-creds.json
   gh secret set CONTROL_PLANE_SHEET_ID --repo wryenmeek/gemini-spark-automations --body "<spreadsheet-id>"
   ```

3. Populate each entry's `drive_file_id` in `pipeline_manifest.json` once the target Drive files are provisioned (entries with `drive_file_id: null` are safely skipped until populated).
4. Verify with a dry run: **Actions → Project Docs to Drive → Run workflow** with `dry_run: true`.

### Token rotation

If Drive or Sheets projection fails with `invalid_grant` or HTTP 401, revoke the old credential grant at <https://myaccount.google.com/permissions>, mint a replacement JSON credential, update `DRIVE_SYNC_CREDENTIALS_JSON`, and re-run the workflow. Rotate at least yearly or after any suspected exposure.
