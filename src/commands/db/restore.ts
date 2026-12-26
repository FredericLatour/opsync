import type { Command } from "commander";
import type { BackupSource } from "../../catalog";
import { resolveDbContainer } from "../../db/client";
import { executeRestore, prepareRestoreSqlStream } from "../../db/restorer";
import { describeSource, reportRestore } from "../../reporter";
import { getStreamFromStorage, type StorageReadStream } from "../../storage";
import { confirmAction, ensureDbConfig, getCliContext } from "../context";
import { addRestoreOptions, type RestoreOptions, selectBackup } from "../restore";
import { addStorageOptions, backends, resolveStorage } from "../shared";

async function openSource(source: BackupSource): Promise<StorageReadStream> {
    if ("directFilePath" in source) {
        const file = Bun.file(source.directFilePath);
        return { stream: file.stream(), sizeBytes: file.size };
    }
    return getStreamFromStorage(source.storage, source.key);
}

export function registerDbRestoreCommands(dbCmd: Command): void {
    for (const backend of backends) {
        const location = backend === "s3" ? "S3" : "Folder";
        const cmd = dbCmd.command(`restore-${backend}`)
            .description(`Restore a database from ${backend === "s3" ? "S3-compatible storage" : "a local or mounted directory"}`)
            .argument("<target-env>", "Destination config keyword (from TOML [db.<label>])")
            .option("--database <name>", "Override the target database name");
        addStorageOptions(cmd, backend, "db", "restore");
        addRestoreOptions(cmd, backend).addHelpText("after", examples[backend])
            .action(async (targetEnv: string, opts: RestoreOptions & { database?: string }) => {
                const ctx = getCliContext();
                const profile = ensureDbConfig(ctx, targetEnv);
                const db = opts.database ? { ...profile, database: opts.database } : profile;
                const target = resolveStorage(ctx, backend, "db", opts);
                const source = await selectBackup(target, opts, ctx.settings.rolling, "db", db.database);
                if (!source) return;

                const container = await resolveDbContainer(db, opts.container);
                const details = {
                    targetEnv, database: db.database, source: describeSource(source),
                    dialect: db.dialect === "pg" ? "pg" as const : undefined,
                };
                const input = await openSource(source);
                const sizeMb = input.sizeBytes === undefined ? undefined : (input.sizeBytes / (1024 * 1024)).toFixed(2);
                try {
                    confirmAction(`RESTORE Database from ${location} (OVERWRITES TARGET DATA)`, [
                        `Target Engine: ${db.host}:${db.port} (${db.database})`,
                        `Container:     ${container?.name ?? "native database client"}`,
                        `Source Backup: ${details.source}`,
                        ...(sizeMb !== undefined ? [`Size:          ${sizeMb} MB`] : []),
                    ], opts.yes, opts.format === "json");
                } catch (error) {
                    await input.stream.cancel().catch(() => {});
                    throw error;
                }

                const start = Date.now();
                try {
                    if (input.sizeBytes === 0) {
                        await input.stream.cancel().catch(() => {});
                        throw new Error("SQL backup is empty.");
                    }
                    if (opts.format !== "json") console.log(`⏳ Streaming restore into ${db.database}...`);
                    await executeRestore({ targetDb: db, container, sqlStream: prepareRestoreSqlStream(input.stream, db.dialect) });
                    reportRestore({
                        ...details, status: "success", durationMs: Date.now() - start,
                        sizeMb: sizeMb === undefined ? undefined : Number(sizeMb),
                    }, opts.format);
                } catch (error) {
                    reportRestore({ ...details, status: "error", durationMs: Date.now() - start, error: String(error) }, opts.format);
                    process.exitCode = 1;
                }
            });
    }
}

const examples = {
    s3: `
Examples:
  # Restore 'local' database from the newest backup in S3:
  $ opsync db restore-s3 local --latest

  # Skip confirmation:
  $ opsync db restore-s3 local --latest -y

  # Using a container:
  $ opsync db restore-s3 local --latest -c mysql8

  # Specific S3 key:
  $ opsync db restore-s3 local --file daily/prod_2026_09_20_12_00_00.sql.gz

  # Custom file prefix:
  $ opsync db restore-s3 local --latest --file-prefix snapshot

  # Monthly archive:
  $ opsync db restore-s3 local --latest --folder monthly

  # List available backups:
  $ opsync db restore-s3 local --list

  # Structured JSON output:
  $ opsync db restore-s3 local --latest -y --format json
`,
    folder: `
Examples:
  # Restore 'local' database from the newest backup in [backup_folder].dir:
  $ opsync db restore-folder local --latest

  # Skip confirmation:
  $ opsync db restore-folder local --latest -y

  # Using a container:
  $ opsync db restore-folder local --latest -c mysql8

  # Specific file:
  $ opsync db restore-folder local --file prod_2026_09_20_12_00_00.sql.gz

  # Custom file prefix:
  $ opsync db restore-folder local --latest --file-prefix snapshot

  # Monthly archive:
  $ opsync db restore-folder local --latest --folder monthly

  # List available backups:
  $ opsync db restore-folder local --list

  # Structured JSON output:
  $ opsync db restore-folder local --latest -y --format json
`,
};
