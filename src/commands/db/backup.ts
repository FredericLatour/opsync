import { type Command, Option } from "commander";
import { selectedTables } from "../../db/client";
import { buildPrefix, type DumpMode, dumpDatabase } from "../../db/dumper";
import { report } from "../../reporter";
import { addBackupOptions, type BackupOptions, publishBackup } from "../backup";
import { ensureDbConfig, getCliContext } from "../context";
import { addStorageOptions, backends, resolveStorage } from "../shared";

interface DbBackupOptions extends BackupOptions {
    mode: DumpMode;
    database?: string;
    tables?: string[];
    ignoreTables?: string[];
}

export function registerDbBackupCommands(dbCmd: Command): void {
    for (const backend of backends) {
        const cmd = dbCmd.command(`backup-${backend}`)
            .description(`Back up a database to ${backend === "s3" ? "S3-compatible storage" : "a local or mounted directory"}`)
            .argument("<db-label>", "Database config label (from TOML [db.<label>])")
            .addOption(new Option("--mode <mode>", "What to dump").choices(["full", "schema", "data"]).default("full"))
            .option("--database <name>", "Override the database name from the config")
            .option("--table, --tables <tables...>", "Only dump these tables (space/comma-separated or repeatable)")
            .option("--ignore-table, --ignore-tables <tables...>", "Exclude tables in addition to configured exclusions");
        addStorageOptions(cmd, backend, "db", "backup");
        addBackupOptions(cmd).addHelpText("after", examples[backend])
            .action(async (dbLabel: string, opts: DbBackupOptions) => {
                const ctx = getCliContext();
                const profile = ensureDbConfig(ctx, dbLabel);
                const db = opts.database ? { ...profile, database: opts.database } : profile;
                const defaults = backend === "s3" ? ctx.settings.backup_s3 : ctx.settings.backup_folder;
                const ignoreTables = [...defaults.ignore_tables, ...(opts.ignoreTables ?? [])];
                const tables = selectedTables(opts.tables, ignoreTables);
                const prefix = buildPrefix({ filePrefix: opts.filePrefix, tables, database: db.database });
                const target = resolveStorage(ctx, backend, "db", opts);
                const retention = opts.rolling ? ctx.settings.rolling : undefined;
                const { result } = await publishBackup(target, prefix, retention, (localDir) => dumpDatabase({
                    db, localDir, prefix, tables, ignoreTables, mode: opts.mode, gzip: opts.gzip, container: opts.container,
                }));
                report({
                    ...result, dbLabel, database: db.database, mode: opts.mode, gzip: opts.gzip,
                    dialect: db.dialect === "pg" ? "pg" : undefined,
                }, opts.format);
                if (result.status === "error") process.exitCode = 1;
            });
    }
}

const examples = {
    s3: `
Examples:
  # Baseline: One-shot full backup of 'prod' uploaded directly to S3 configured in [backup_s3].s3 (gzipped by default):
  $ opsync db backup-s3 prod

  # Without compression (uncompressed .sql):
  $ opsync db backup-s3 prod --no-gzip

  # Using a container:
  $ opsync db backup-s3 dev -c mysql8

  # Specific tables:
  $ opsync db backup-s3 prod --tables users orders

  # Exclude tables:
  $ opsync db backup-s3 prod --ignore-tables logs sessions

  # Custom file prefix:
  $ opsync db backup-s3 prod --file-prefix snapshot

  # Custom S3 profile:
  $ opsync db backup-s3 prod --s3 archive

  # Rolling retention:
  $ opsync db backup-s3 prod --rolling

  # Structured JSON output:
  $ opsync db backup-s3 prod --format json
`,
    folder: `
Examples:
  # Baseline: One-shot full backup of 'prod' written directly to [backup_folder].dir (gzipped by default):
  $ opsync db backup-folder prod

  # Without compression:
  $ opsync db backup-folder prod --no-gzip

  # Using a container:
  $ opsync db backup-folder dev -c mysql8

  # Specific tables:
  $ opsync db backup-folder prod --tables users orders

  # Exclude tables:
  $ opsync db backup-folder prod --ignore-tables logs sessions

  # Custom file prefix:
  $ opsync db backup-folder prod --file-prefix snapshot

  # Custom directory:
  $ opsync db backup-folder prod --dir /mnt/backups

  # Rolling retention:
  $ opsync db backup-folder prod --rolling

  # Structured JSON output:
  $ opsync db backup-folder prod --format json
`,
};
