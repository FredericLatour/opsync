import type { Command } from "commander";
import { normalizePrefix } from "../../catalog";
import { dumpN8n } from "../../n8n/dumper";
import { reportN8n } from "../../reporter";
import { addBackupOptions, type BackupOptions, publishBackup } from "../backup";
import { getCliContext } from "../context";
import { addStorageOptions, backends, resolveStorage } from "../shared";

interface N8nBackupOptions extends BackupOptions {
    user?: string;
    decrypted: boolean;
}

export function registerN8nBackupCommands(n8nCmd: Command): void {
    for (const backend of backends) {
        const cmd = n8nCmd.command(`backup-${backend}`)
            .description(`Back up n8n workflows and credentials to ${backend === "s3" ? "S3-compatible storage" : "a local or mounted directory"}`)
            .option("--decrypted", "Export credentials in plaintext for migration", false);
        addStorageOptions(cmd, backend, "n8n", "backup");
        addBackupOptions(cmd).addHelpText("after", examples[backend])
            .action(async (opts: N8nBackupOptions) => {
                const ctx = getCliContext();
                const defaults = ctx.settings.backup_n8n;
                const container = opts.container ?? defaults.container;
                const target = resolveStorage(ctx, backend, "n8n", opts);
                const prefix = normalizePrefix(opts.filePrefix ?? "n8n");
                const retention = opts.rolling ? ctx.settings.rolling : undefined;
                const { result, dump } = await publishBackup(target, prefix, retention, (localDir) => dumpN8n({
                    localDir, prefix, container, user: opts.user ?? defaults.user, gzip: opts.gzip, decrypted: opts.decrypted,
                }));
                reportN8n({
                    ...result, service: "n8n", container: dump?.container ?? container ?? "(unspecified)",
                    gzip: opts.gzip, decrypted: opts.decrypted,
                    workflowsCount: dump?.workflowsCount, credentialsCount: dump?.credentialsCount,
                }, opts.format);
                if (result.status === "error") process.exitCode = 1;
            });
    }
}

const examples = {
    s3: `
Examples (using [backup_n8n].container unless --container is supplied):
  # Backup running n8n container to S3 configured in [backup_n8n].s3 (gzipped .tar.gz):
  $ opsync n8n backup-s3

  # With rolling retention (daily/monthly tiers in S3):
  $ opsync n8n backup-s3 --rolling

  # Without compression (uncompressed .tar):
  $ opsync n8n backup-s3 --no-gzip

  # Specific S3 profile and container:
  $ opsync n8n backup-s3 --s3 prod --container 'n8n.*'

  # Export decrypted credentials for migration:
  $ opsync n8n backup-s3 --decrypted

  # Structured JSON output:
  $ opsync n8n backup-s3 --format json
`,
    folder: `
Examples (using [backup_n8n].container unless --container is supplied):
  # Backup running n8n container to [backup_n8n].dir or an explicit directory:
  $ opsync n8n backup-folder --dir ./backups/n8n

  # With rolling retention (daily/monthly tiers):
  $ opsync n8n backup-folder --dir ./backups/n8n --rolling

  # Export decrypted credentials for migration:
  $ opsync n8n backup-folder --dir ./backups/n8n --decrypted

  # Structured JSON output:
  $ opsync n8n backup-folder --dir ./backups/n8n --format json
`,
};
