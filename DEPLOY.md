# Operations at the DSL

For the Digital Sustainability Lab (DSL): what running the Time Use Tool involves and how to start,
update, back up and fill it with data.

## Overview

Each environment runs one Compose stack with three services:

| Service | Purpose |
| --- | --- |
| `tut_app` | the web app (Next.js, port 3000), reachable through Traefik on the network `web` |
| `tut_migrate` | runs briefly before every start, brings the database schema up to date and exits |
| `tut_db` | the official PostgreSQL 17 image, data in `{{ dsl_apps_data_dir }}/time-use-tool[-prod]/tut_pgdata`. On the first start it runs `init.sql` (database and logins). Internal network of the stack only, no published port |

| | Test | Production |
| --- | --- | --- |
| Compose file | `deploy/dsl/test/compose.yml` | `deploy/dsl/prod/compose.yml` |
| Domain | `time-use-tool-test.digisus-lab.ch` | `time-use-tool.digisus-lab.ch` |
| Image tag | `:test` (latest build of `develop`) | `:prod` (latest build of `main`) |
| SWITCH edu-ID | `login.test.eduid.ch` | `login.eduid.ch` |
| Data | empty, test accounts only | real data (one-time import) |

## Values to check

The Compose files follow the format of the Infrastructure repository. A few values are assumptions
about your setup and may need adjusting:

| Value | Where (in both files) |
| --- | --- |
| Image path `registry.gitlab.ti.bfh.ch/digital-sustainability-lab/time-use-tool/time-use-tool-app` | `image:` of `tut_migrate`, `tut_app` |
| Traefik entrypoint `websecure` and certresolver `letsencrypt` | labels of `tut_app` |
| Vault paths `{{ secrets.<env>.tut.… }}` (test: `dev1`, production: `prod`) | environment of all three services |
| Data directory `{{ dsl_apps_data_dir }}/…/tut_pgdata` | `volumes:` of `tut_db` |
| `init.sql` next to `compose.yml`: a copy of `db/bootstrap/bootstrap.sql` from this repository, readable for all (`chmod 644`). If it is missing, `docker compose up` stops with "bind source path does not exist" | `volumes:` of `tut_db` |
| Domain | `tut_app`: Traefik `Host(...)` rule, `APP_ORIGIN`, `SWITCH_OIDC_REDIRECT_URI` (all three must be the same domain) |

## Images

1. Create the GitLab project as a pull mirror of the GitHub repository, with the branches `develop`
   and `main`. Turn on **"Trigger pipelines for mirror updates"** and enable the **container
   registry**.
2. The pipeline (`.gitlab-ci.yml`) builds the image `time-use-tool-app` with kaniko; it needs no
   privileged runner. The database runs the official image `postgres:17.11-trixie` (Docker Hub).
   - A new commit on `develop` produces the tag `:test` (job `app-image-test`).
   - A new commit on `main` produces the tag `:prod` (job `app-image-prod`).
   - Every build is also tagged with its short commit id (e.g. `:ed50bc4`); a git tag `vX.Y.Z`
     additionally produces `:vX.Y.Z`.
3. **Release:** the project team merges `develop` into `main` once the test environment is checked,
   and tells the DSL.

## SWITCH edu-ID

Login with SWITCH edu-ID needs one OIDC client per environment in the SWITCH Resource Registry:

| | Test | Production |
| --- | --- | --- |
| Federation / issuer | `https://login.test.eduid.ch/` | `https://login.eduid.ch/` |
| Redirect URI | `https://time-use-tool-test.digisus-lab.ch/api/auth/switch/callback` | `https://time-use-tool.digisus-lab.ch/api/auth/switch/callback` |

- Client authentication: `client_secret_basic`.
- Scopes: `openid email profile https://eduid.ch/scope/userinfo.read` (the app reads e-mail and name
  from the UserInfo endpoint).
- Client ID and secret go into the vault as `switch_oidc_client_id` / `switch_oidc_client_secret`.

Until the registration exists, leave both values empty: the app then runs with password login only.

## Secrets

Seven entries per environment:
- `db_superuser_password`
- `db_owner_password`, `db_app_password`, `db_service_password`
- `reset_decoy_secret`
- `switch_oidc_client_id`, `switch_oidc_client_secret`

Any value without the characters `"` `\` `$` works (YAML and Compose treat them specially); the
passwords are passed in their own variables, not inside URLs. The database passwords take effect on
the first start (`init.sql`). To change a login password later:
1. `docker compose exec tut_db psql -U postgres -c "ALTER ROLE tut_prod_app PASSWORD '<new>'"`;
2. change the value in the vault;
3. `docker compose up -d`.

## First start

```bash
docker compose pull
docker compose up -d
docker compose ps -a                  # tut_db and tut_app "healthy", tut_migrate "Exited (0)"
curl -s https://<domain>/api/health   # {"status":"ok"}
```

On the first start with an empty data directory, `tut_db` runs `init.sql`: it creates the database
and its three logins. `init.sql` only runs while the data directory is empty. If the first start
failed, or the data directory existed before `init.sql` was in place, `docker compose logs tut_db` and
`docker compose logs tut_migrate` show why. Then, **only for a new installation without data**:
1. `docker compose down`;
2. empty the data directory;
3. fix the value and `docker compose up -d` again.

**First admin in the test environment:** the person signs up on the page, then:

```bash
docker compose run --rm -e ALLOW_REMOTE_DB=1 tut_migrate node db/scripts/set-admin.mjs person@bfh.ch
```

Further admins can then be appointed in the app itself.

## Updates

- **Install an update:** `docker compose pull && docker compose up -d`. The app only starts after
  `tut_migrate` succeeded.
- **Before every production update** take a backup: migrations only run forward.
- **Back to the previous version:** set the image of `tut_migrate` and `tut_app` to the commit tag of
  the previous build (e.g. `:ed50bc4`, listed in the GitLab registry). If the update changed the
  database, also restore the backup.

## Backups

Copying the data directory of a running PostgreSQL does not give a usable backup. Take a regular dump
instead, e.g. daily via cron:

```bash
docker compose exec -T tut_db pg_dump -U postgres -d tut_prod -Fc > /backup/tut_prod_$(date +%F).dump
```

The dumps contain personal data: store them encrypted and delete them after the agreed retention
period.

**Restore** into an empty data directory:

```bash
docker compose down
# empty the data directory {{ dsl_apps_data_dir }}/time-use-tool-prod/tut_pgdata
docker compose up -d --wait tut_db   # init.sql: empty database + logins
docker compose exec -T tut_db pg_restore -U postgres -d tut_prod --single-transaction < /backup/<file>.dump
docker compose up -d
```

## Data import (one-time, production)

The project team hands over two files, encrypted: `data_export.sql` and `data_export.manifest.json`.
For the test environment it may be `data_export_admins.sql` (admin accounts only, no courses and no
time data) with its manifest instead: same steps, with that file name.

The import only runs into a freshly started, still empty production database. If test accounts were
created there before, start again with an empty database first: `docker compose down`, empty the
data directory, `docker compose up -d`.

1. Put both files in the same directory on the host, e.g. `/srv/tut-import`, readable (`chmod 644`).
   Then import:
   ```bash
   docker compose run --rm -e ALLOW_REMOTE_DB=1 -v /srv/tut-import:/import:ro \
     tut_migrate node db/scripts/import-data.mjs /import/data_export.sql
   ```
   The import is a single transaction: all or nothing. It checks the checksum and the row counts
   against the manifest and reports `manifest ok` and `imported: {…}` on success.
2. Delete both files on the host.
3. An admin signs in and checks the numbers. Then take the first backup.

## Traefik notes

- `traefik.docker.network=web` is needed because `tut_app` is attached to two networks.
- The app's login rate limits work per client IP, so Traefik must see the real client addresses. If a
  load balancer or NAT sits in front, please tell the project team. Please do not turn on
  `forwardedHeaders.insecure`.
- HSTS comes from a middleware in the labels; otherwise Traefik's defaults are fine.
