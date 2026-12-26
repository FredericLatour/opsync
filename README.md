# Opsync

Opsync is a command-line tool for backing up and restoring MySQL, PostgreSQL, and n8n.

## Overview

| Command group | What you can do |
| --- | --- |
| [`opsync db`](#database-commands) | Save a database as SQL, restore a dump, or copy selected tables directly between two databases of the same engine. |
| [`opsync n8n`](#n8n) | Export workflows and credentials from a running n8n container into an archive, then import either or both into a running instance. |

Both groups write timestamped backups to a local or mounted folder or to an
S3-compatible bucket. Add `--rolling` to keep recent daily backup files and one
snapshot per UTC month.

Backup and restore commands accept `--format markdown` (the default),
`--format text`, or `--format json`. For cron and CI, JSON results go to stdout,
diagnostics go to stderr, and failures return a nonzero exit status. Use `--yes`
to confirm unattended restores and direct table operations. Restoring data with
`--format json` requires `--yes`.

## Install

Download the archive for your OS and CPU and verify it against `SHA256SUMS` from
[GitHub Releases](https://github.com/FredericLatour/opsync/releases). Each archive contains `opsync`,
the license, dependency notices, this README, and an example configuration.

```sh
# Linux; on macOS use: shasum -a 256 -c SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
tar -xzf opsync-2.0.0-linux-x64.tar.gz
mkdir -p ~/.local/bin
install -m 755 opsync ~/.local/bin/opsync
opsync --version
opsync --help
```

Add `~/.local/bin` to `PATH` if needed. Binary releases target Linux (glibc) and
macOS, on x64 and arm64. Windows is not currently tested or released.

To build from source, install the Bun version in `.bun-version` and run the following commands.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check
bun run build
./dist/opsync --help
```

The binary includes Bun. Database operations use `mysqldump` and `mysql` for MySQL,
or `pg_dump` and `psql` for PostgreSQL. Install them locally or use a running
container containing the appropriate clients. n8n exports and imports require Docker,
`tar` on the host, and `sh`, `mktemp`, `grep`, and the n8n CLI inside the container.
Use database clients compatible with the server version.

## Configure

Opsync reads the first configuration file it finds in this order.

1. `./.opsync.toml`
2. `./opsync.toml`
3. `~/.opsync.toml`
4. `~/opsync.toml`

Pass `--config /path/to/file.toml` to use only that file. `--version` and
subcommand help, such as `opsync db backup-folder --help`, work before you
configure a connection. Create a file with the tables you need, or copy the
[example configuration](opsync-example.toml). Keep real credentials out of
version control.

```sh
cp opsync-example.toml opsync.toml
chmod 600 opsync.toml
```

This configuration connects to a PostgreSQL database named `example`. Set
`LOCAL_DB_PASSWORD` in the environment that runs Opsync and fill in your
connection details.

```toml
[db.local]
dialect = "pg"
host = "127.0.0.1"
port = 5432
database = "example"
user = "backup_user"
password = "${LOCAL_DB_PASSWORD}"

[backup_folder]
dir = "./backups/db"
```

Run `opsync db backup-folder local` to write your first SQL backup under
`./backups/db` in the working directory. The argument `local` selects `[db.local]`.

### Environment variables

Use `${ENV_VAR}` inside any TOML string value. Write `$${LITERAL}` when you
want the literal text `${LITERAL}`. An unset variable stops configuration
loading and the error identifies the variable. S3 profiles also accept the
environment fallbacks listed below.

### Database connections (`[db.<label>]`)

Define one profile for each database connection you use. An n8n-only
configuration can omit the `db` table.

| Key | Required? | Meaning and default |
| --- | --- | --- |
| `dialect` | No | Database engine. Defaults to `"mysql"`. Use `"pg"` for PostgreSQL. |
| `host` | Yes | Hostname or IP address reachable from the database client. |
| `port` | Yes | TCP port (1–65535). Usually `3306` for MySQL or `5432` for PostgreSQL. |
| `database` | Yes | Name of the database on the server. |
| `user` | Yes | Database login name. |
| `password` | Yes | Database password. Use `""` for an empty password. |
| `container` | No | Docker container in which to run the database client. Omit to run it on the host. `--container` overrides this setting. |

### S3 connections (`[s3.<label>]`)

Define one profile for each S3 destination. For example, with credentials in
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`, these settings select the
`archive` profile and store database backups under `databases/example/`.

```toml
[s3.archive]
bucket = "example-backups"
endpoint = "https://s3.example.com"
region = "us-east-1"

[backup_s3]
s3 = "archive"
prefix = "databases/example"
```

An explicit TOML value takes precedence. For an omitted key, Opsync tries
the environment variables in the order shown. Required values must resolve
when the configuration loads.

| Key | Required? | Purpose | Fallback when omitted |
| --- | --- | --- | --- |
| `bucket` | Yes | Bucket name | None. Set in TOML. |
| `endpoint` | Yes | S3 service URL | `S3_ENDPOINT`, then `AWS_ENDPOINT_URL_S3`, then `AWS_ENDPOINT_URL` |
| `region` | Yes | Signing region | `AWS_REGION`, then `AWS_DEFAULT_REGION` |
| `accessKeyId` | Yes | Access key ID | `AWS_ACCESS_KEY_ID` |
| `secretAccessKey` | Yes | Secret access key | `AWS_SECRET_ACCESS_KEY` |
| `sessionToken` | No | Session token for temporary credentials | `AWS_SESSION_TOKEN`, otherwise omitted |

### Database backup defaults (`[backup_folder]` and `[backup_s3]`)

These tables supply defaults for the corresponding database backup and restore
commands. All keys are optional in TOML. Command-line options override these
defaults, except `--ignore-tables`, which extends the configured list.

| Table | Key | Purpose and default |
| --- | --- | --- |
| `[backup_folder]` | `dir` | Local or mounted directory. Supply `--dir` if unset. A restore from an existing `--file` path can omit the directory. |
| `[backup_folder]` | `ignore_tables` | Array of table names to exclude from folder backups. Defaults to `[]`. |
| `[backup_s3]` | `s3` | S3 profile label. Supply `--s3` if unset. |
| `[backup_s3]` | `prefix` | Key prefix within the bucket. Defaults to the bucket root. Override with `--s3-prefix`. |
| `[backup_s3]` | `tmp_dir` | Local directory for staging dumps before upload. Defaults to `opsync` under the system temporary directory. Override with `--tmp-dir` on `backup-s3`. |
| `[backup_s3]` | `ignore_tables` | Array of table names to exclude from S3 backups. Defaults to `[]`. |

### n8n backup defaults (`[backup_n8n]`)

The n8n commands use their own defaults for both backup and restore. For
example, these settings select a running container and a local archive folder.

```toml
[backup_n8n]
container = "project-n8n-1"
dir = "./backups/n8n"
```

| Key | Purpose and default |
| --- | --- |
| `container` | Required for export or import unless you pass `--container`. Listing archives only needs storage. |
| `dir` | Local or mounted archive directory. Supply `--dir` for folder commands if unset, except when restoring an existing `--file` path. |
| `s3` | S3 profile label. Opsync checks `--s3`, then this key, then `[backup_s3].s3`. One is required for S3 commands. |
| `prefix` | Optional S3 key prefix. Defaults to `"n8n"`. Override with `--s3-prefix`. |
| `tmp_dir` | Optional local staging directory for S3 backups and all restores. Defaults to `opsync` under the system temporary directory. Override with `--tmp-dir`. |
| `user` | Optional user for the n8n CLI inside the container. Defaults to the container’s configured user. Override with `--user`, for example `--user 1000:1000`. |

### Rolling retention (`[rolling]`)

Add `--rolling` to a database or n8n backup command to enable retention. Each
run saves a daily file. The first backup for a filename prefix in a UTC month
also supplies that month’s snapshot. All four settings are optional.

| Key | Default | Meaning |
| --- | --- | --- |
| `keep_last` | `15` | Number of recent daily **files** to keep per prefix. Must be at least 1. |
| `keep_months` | `12` | Number of monthly snapshots to keep per prefix. Set to 0 to skip the monthly step. |
| `daily` | `"daily"` | Subfolder or S3 key segment for daily files. |
| `monthly` | `"monthly"` | Subfolder or S3 key segment for monthly snapshots. |

Choose distinct, single folder names for `daily` and `monthly`. Use a separate
filename prefix or storage location for each environment, engine, dump mode,
and table selection you want to retain independently. Schedule only one writer
at a time for each backup set.

SQL dumps and n8n archives have independent retention counts, even when
their prefixes match. Compressed and uncompressed backups of the same kind
share a count. Each run protects its newly published daily file from pruning.
If a later retention step fails, the error report includes the published
file and any completed deletions.

New daily and one-shot filenames end in a 32-character, time-ordered UUIDv7 before the extension.
Older filenames remain discoverable. Within the same UTC second, new filenames
sort ahead of legacy ones. For a tie between legacy files, the filename
determines the order because the original creation order is unavailable.

## Database commands

### Back up and restore

Use the database profile label after the command. The examples below use
`local` and the folder and S3 settings from the configuration examples.

| Example | What it does |
| --- | --- |
| `opsync db backup-folder local` | Writes a timestamped SQL dump to `./backups/db`. |
| `opsync db restore-folder local --list` | Lists matching local dumps. Use `--latest` or `--file` to restore one into `local`. |
| `opsync db backup-s3 local --rolling` | Uploads a dump to the `example-backups` bucket and applies retention under `databases/example/`. |
| `opsync db restore-s3 local --latest` | Retrieves the newest matching dump from S3 and prompts before restoring it into `local`. |

Backups use gzip compression by default. Use `--no-gzip` to write plain `.sql`.

| Mode | Contents and restore requirements |
|---|---|
| `--mode full` (default) | Schema and rows. Restoring can replace the selected tables. |
| `--mode schema` | Definitions without rows. Restoring can replace existing objects. |
| `--mode data` | Rows for an existing, compatible schema. Existing destination triggers may run as rows are inserted. |

Whole-database MySQL `full` and `schema` backups include routines and table
triggers. Explicit table selections include the selected tables’ triggers
and omit database-wide routines. MySQL `data` backups omit trigger and routine
definitions. Opsync does not check for schema compatibility or migrate rows
between different schemas.

`--tables users orders` selects specific tables. `--ignore-tables logs,sessions`
extends the configured exclusions. Both flags accept space- or comma-separated
names. Exclusions take precedence. An explicitly empty selection or one
entirely removed by exclusions fails before export. Omit `--tables` to back
up the whole database subject to the configured exclusions.

`--database <name>` overrides the profile’s database for a backup or restore.
Backup filenames start with the database name. For `--tables`, Opsync joins
the remaining table names with underscores after applying exclusions.
Use `--file-prefix <name>` to choose your own prefix.
Restores look for the target database name by default. Pass the source filename
prefix when listing or selecting a differently named backup set.

Use `--list` to see matching files in the storage root and both rolling
folders. `--latest` picks the newest match across the root and daily folder.
Add `--folder monthly` to search only the monthly folder (use its configured
name). `--file-prefix ""` lists all matching file types with `--list`.
`--latest` requires a nonempty prefix to keep backup sets separate.

For an exact backup, use `--file`. S3 keys are relative to the selected S3
prefix. Local filenames and relative keys such as `daily/snapshot.sql`
resolve inside `--dir` or the configured backup directory. Use an absolute
path or start the path with `./` or `../` to read a direct local file.
With no backup directory configured, relative paths use the working directory.
These rules also apply to n8n archives.

### Direct table transfers

To move selected tables, name the source and destination profiles explicitly.
Here `staging` is a second database profile using the same engine as `local`.
Each command prompts for confirmation. `dump-import` always transfers the
selected tables’ definitions and rows, including their triggers. It can replace
a destination table even if its schema differs. Database-wide routines stay
untouched. Dependencies outside the selection must exist on the destination.

| Example | What it does |
| --- | --- |
| `opsync db dump local users --output users.sql` | Writes the selected table’s schema and rows to a plain SQL file. The default output is `./dump.sql`. |
| `opsync db import staging users.sql` | Executes the local SQL file against `staging`. |
| `opsync db dump-import local staging users` | Streams the selected table directly from `local` into `staging` without an intermediate file. |

### Running database clients in Docker

By default Opsync runs the database client on the host. If the host lacks the
client or the database has no published host port, choose a running container
that has the client and can reach the database. For example, set
`container = "postgres.*"` in `[db.local]` or pass `--container 'postgres.*'`
for one command. The container needs `pg_dump` or `mysqldump` for export and
`psql` or `mysql` for import. Backup paths refer to the host running Opsync.

Set `host` and `port` as seen from the client. For example, if PostgreSQL
publishes container port 5432 on host port 15432, the connection changes as follows.

| Where the client runs | `host` | `port` |
| --- | --- | --- |
| On the Docker host | `127.0.0.1` for the locally published database | `15432` (published port) |
| Inside the database container | `127.0.0.1` | `5432` (internal port) |
| In another container on the same Docker network | Database service name, such as `postgres` | `5432` (internal port) |

MySQL uses TCP even for `localhost`. For a connection from a container back to
a host service, availability of `host.docker.internal` depends on the platform.

Select a container by its exact name, full ID, an ID prefix of at least 12
characters, or a name pattern. A pattern matches the whole name. In `'postgres.*'`,
the dot is literal and `*` matches zero or more characters. Quote patterns in the
shell. Exactly one running container must match. Check `docker ps` if none match.
If several match, Opsync lists their names. Database commands also accept shorter
unique hexadecimal ID prefixes, giving an exact short name priority.

For `dump-import`, `--container` selects a client container for both ends.
Use `--source-container` or `--target-container` to override it for one end.
With no CLI override, each end uses its own profile’s `container` setting.

### What a database restore changes

Restores can overwrite existing objects. Test in an isolated destination first.
PostgreSQL dumps preserve COPY data, functions, and psql markers and omit
source ownership, grants, and tablespaces. Schema and full dumps can replace
objects included in the dump. Data-only imports add rows to an existing
schema. Partial table dumps may depend on other objects in the destination.

Opsync rejects empty SQL payloads. SQL and decompression errors stop the
command, though earlier statements may already have committed. Database
backups, S3 uploads, rolling copies, restores, and direct transfers stream
SQL in chunks. MySQL DEFINER cleanup preserves non-UTF-8 binary literals
and the view’s `SQL SECURITY` mode. MariaDB-specific clients and flags are
unsupported.

## n8n

Set `[backup_n8n].container` or pass `--container` to select the running n8n
instance for each export or import. Use an exact name or ID, an ID prefix of at
least 12 characters, or a quoted name pattern such as `--container 'n8n.*'`
that matches a single running container. `--list` only reads storage and can
run while the instance is offline. The examples use the `project-n8n-1`
container and archive locations configured above.

| Example | What it does |
| --- | --- |
| `opsync n8n backup-folder --rolling` | Saves workflows and credentials to `./backups/n8n` and applies rolling retention. |
| `opsync n8n restore-folder --latest --only workflows` | Imports just the workflows from the newest matching local archive. |
| `opsync n8n backup-s3 --s3 archive` | Uploads the archive to the `archive` profile under the `n8n/` key prefix. |
| `opsync n8n restore-s3 --s3 archive --list` | Lists archives in S3. Use `--latest` or `--file <key>` to import one into the selected container. |

Both restore commands accept `--list`, `--latest`, and `--file` with the same
selection rules as database restores. Archive filenames start with `n8n_` by
default. If you set `--file-prefix` on backup, use the same prefix for discovery.

### Archive contents and credentials

An n8n backup is a `.tar.gz` archive (`.tar` with `--no-gzip`) containing
`workflows.json`, `credentials.json`, and `manifest.json`. Empty instances
produce valid empty exports. For full-instance recovery, back up users,
projects and sharing, execution history, binary data, and the instance
encryption key separately.

Credentials are encrypted by default. To use them after restore, the
destination needs the original n8n encryption key. For a migration to an
instance with a different key, `--decrypted` exports credentials in plaintext.
Protect that archive as a secret.

By default, restores import credentials before workflows. Use `--only workflows`
or `--only credentials` to import just one. Before the first import, Opsync
checks the selected payloads’ basic structure and compares their item counts
with the archive manifest when present. Legacy archives without a manifest
are accepted. The two imports are separate operations. If the workflow import
fails after credentials were imported, the report identifies the completed
credential import. Imported items retain their IDs, so
a matching ID can overwrite an existing item. Temporary container files are
cleaned up on failure. See the [n8n server CLI documentation](https://docs.n8n.io/hosting/cli-commands/).

The optional `docker-compose.n8n.yml` example publishes a loopback-only port
and keeps n8n’s generated encryption key in a persistent volume. Preserve the
volume or its key to recover encrypted credentials.

## Project layout

- `src/`: CLI entry point (`cli.ts`), configuration, storage, rolling, reporting, and domain subfolders (`db/`, `n8n/`, `commands/`).
- `tests/`: unit tests and optional Docker integration tests.
- `tooling/`: build and integration-test runners.
- `docs/`: release instructions.

## Testing

Run commands from the project root after installing dependencies with
`bun install --frozen-lockfile --ignore-scripts`.

```sh
bun run test                 # self-contained tests; Docker suites normally skip
bun run typecheck            # TypeScript checks only
bun run lint                 # Bun's built-in linter for src, tests, and tooling
bun run check                # typecheck, lint, and self-contained tests
bun run test:integration     # real PostgreSQL, MySQL, n8n, and Garage S3 containers
```

### Self-contained tests

These tests need Bun and the host's `sh`/`tar` utilities, but no database server,
Docker daemon, cloud account, or real credentials. Some use real temporary files,
child processes, or a loopback HTTP server, so they are more than pure unit tests.

| Area | What is exercised |
| --- | --- |
| Configuration and CLI | TOML validation/defaults, missing configuration, help/version without configuration, error messages, JSON output, and invalid restore options. CLI tests launch a separate process with temporary configuration. |
| Database commands | Native/Docker arguments, password handling and redaction, mixed-engine rejection, gzip preparation, and preserving literal data during MySQL DEFINER cleanup. |
| Files and retention | Real filesystem writes, mode 0600, atomic replacement on failure, daily pruning, one monthly snapshot, custom folders, and isolation between filename prefixes. |
| n8n and Docker helpers | Container selection and ambiguity, user overrides, temporary-file cleanup through a stub n8n command, archive round trips, and rejection of links/unexpected archive entries. |
| Reporting | Markdown/JSON formatting and success/error output. |
| S3 listing | A local HTTP fixture exercises the real S3 adapter and Bun S3 client across two listing pages; details below. |

Tests clean up their fixture files afterward. Some use reserved `test-*` paths
in the project root; do not put your own data there or run multiple copies of the
suite concurrently in the same directory.

### How S3 is tested

The integration suite runs a real **Garage S3 container** (`dxflrs/garage:v2.3.0`).
The harness generates fresh access credentials for each run, creates a single-node
cluster and the `opsync-fixture` bucket automatically, and waits until the bucket
accepts S3 requests. No AWS account or application configuration is needed.

[`tests/s3.integration.test.ts`](tests/s3.integration.test.ts) uses Opsync's real
`S3Storage` adapter and Bun S3 client to verify:

- Byte-for-byte upload/download of gzip data, object names containing spaces,
  plus signs and Unicode, storage-prefix normalization, deletion and missing objects.
- An 11 MiB multipart upload, checking the multipart ETag and downloaded bytes.
- Pagination over 1,001 real objects. The test confirms Garage truncates the first
  page and Opsync finds the newest backup on the next page.
- Daily and monthly retention deletion, preservation of other profiles' backups,
  and preservation of the first monthly snapshot.
- Rejection of requests signed with an invalid secret, with errors propagated by
  backup discovery.

The PostgreSQL suite also dumps a fixture database with gzip, uploads it to Garage,
downloads it, and restores it into another database. Assertions check the restored
rows, JSON values, function behavior, and identity sequence state. A separate
CLI test streams 600,000 rows through `db backup-s3` and `db restore-s3` and
checks the restored row count and every payload.

Run all of these with Docker Compose v2 available:

```sh
bun run test:integration
```

The fast suite still keeps [`tests/storage.test.ts`](tests/storage.test.ts): a small
loopback HTTP server supplies two deterministic XML listing pages, and a separate
test injects a listing error. These are regression tests for pagination and error
propagation; the HTTP fixture does not validate signatures. To run just these
Docker-free checks:

```sh
bun test tests/storage.test.ts
```

Both approaches require local network access. The integration fixture covers
single-node Garage over HTTP; TLS/reverse-proxy configuration, cluster failures,
fine-grained bucket permissions, and other S3 providers are not covered.

### Docker integration tests

`bun run test:integration` uses [`tooling/integration.ts`](tooling/integration.ts)
and [`compose.test.yml`](compose.test.yml) to create a randomly named Compose
project, start services, wait for health checks, run the integration suites, and
remove the containers/volumes in a `finally` block. Data lives in container tmpfs
mounts. Garage binds an automatically assigned port on `127.0.0.1` so the host's
Bun client can reach it; the other services publish no ports. The only host bind
mount is the read-only [`tests/fixtures/garage.toml`](tests/fixtures/garage.toml)
test configuration. No application data directories are mounted. Docker Compose
v2 is required, and images may be downloaded on the first run.

These tests exercise application functions, native clients, the S3 adapter
and the PostgreSQL S3 CLI commands. Coverage varies by command and option.

| Service | Fixture | What the round trips check |
| --- | --- | --- |
| PostgreSQL | `postgres:18` | Schema/full/data dumps, gzip, tables/views/functions, identity sequence state, constraints, table inclusion/exclusion, streaming transfers, and export/import failures. SQL-error tests also check the documented partial-restore behavior. |
| MySQL | `mysql:8.0.46` | Compressed dumps, view security modes, trigger and routine scope, table exclusions, binary and literal row data, and full table transfers. |
| n8n | `docker.n8n.io/n8nio/n8n:2.34.6` | Empty-instance exports, workflow/credential import and export, decrypted credential contents, archive extraction, and re-import using the container's configured user. |
| S3 | `dxflrs/garage:v2.3.0` | Upload/download/delete, multipart uploads, pagination, retention, invalid signatures, and a PostgreSQL dump/restore through S3. |

The harness supplies `OPSYNC_PG_TEST_CONTAINER`, `OPSYNC_MYSQL_TEST_CONTAINER`,
`OPSYNC_N8N_TEST_CONTAINER`, and `OPSYNC_S3_TEST_CONFIG` (JSON containing the disposable
endpoint, bucket, region and credentials). Without those variables the corresponding
suites skip, which is expected during `bun run test` or `bun run check`. Bun may also count
skipped setup/teardown hooks in its skip total. Use the harness for disposable
fixtures rather than pointing these tests at application containers.

## Building and releases

```sh
bun run build
bun run release:build bun-darwin-arm64
```

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md), and
[the release guide](docs/RELEASING.md). Opsync is MIT licensed.
