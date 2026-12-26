import { type Command, Option } from "commander";
import { resolveN8nContainer } from "../../n8n/dumper";
import { PartialImportError, restoreN8n } from "../../n8n/restorer";
import { describeSource, reportN8nRestore } from "../../reporter";
import { confirmAction, getCliContext } from "../context";
import { addRestoreOptions, type RestoreOptions, selectBackup } from "../restore";
import { addStorageOptions, backends, resolveStorage } from "../shared";

interface N8nRestoreOptions extends RestoreOptions {
    user?: string;
    only?: "workflows" | "credentials";
}

export function registerN8nRestoreCommands(n8nCmd: Command): void {
    for (const backend of backends) {
        const cmd = n8nCmd.command(`restore-${backend}`)
            .description(`Restore n8n workflows and credentials from ${backend === "s3" ? "S3-compatible storage" : "a local or mounted directory"}`)
            .addOption(new Option("--only <scope>", "Restore only workflows or credentials").choices(["workflows", "credentials"]));
        addStorageOptions(cmd, backend, "n8n", "restore");
        addRestoreOptions(cmd, backend).addHelpText("after", examples[backend])
            .action(async (opts: N8nRestoreOptions) => {
                const ctx = getCliContext();
                const defaults = ctx.settings.backup_n8n;
                const target = resolveStorage(ctx, backend, "n8n", opts);
                const container = !opts.list && (opts.file || opts.latest)
                    ? await resolveN8nContainer(opts.container ?? defaults.container)
                    : undefined;
                const source = await selectBackup(target, opts, ctx.settings.rolling, "n8n", "n8n");
                if (!source || !container) return;
                const details = { service: "n8n" as const, container: container.name, source: describeSource(source) };
                confirmAction("n8n restore", [
                    `Container: ${container.name}`,
                    `Source: ${details.source}`,
                    `Scope: ${opts.only ?? "workflows & credentials"}`,
                ], opts.yes, opts.format === "json");

                const start = Date.now();
                try {
                    const result = await restoreN8n({
                        source, container, user: opts.user ?? defaults.user, only: opts.only, localDir: target.tmpDir,
                    });
                    reportN8nRestore({
                        ...details, status: "success", workflowsCount: result.workflowsCount,
                        credentialsCount: result.credentialsCount, durationMs: result.durationMs,
                    }, opts.format);
                } catch (error) {
                    reportN8nRestore({
                        ...details, status: "error", durationMs: Date.now() - start, error: String(error),
                        credentialsCount: error instanceof PartialImportError ? error.credentialsCount : undefined,
                    }, opts.format);
                    process.exitCode = 1;
                }
            });
    }
}

const examples = {
    s3: `
Examples (using [backup_n8n].container unless --container is supplied):
  # List available n8n backups in S3:
  $ opsync n8n restore-s3 --list

  # Restore newest backup to n8n:
  $ opsync n8n restore-s3 --latest -y

  # Restore from a specific S3 key:
  $ opsync n8n restore-s3 --file daily/n8n_2026_09_22_12_00_00.tar.gz -y

  # Restore only workflows:
  $ opsync n8n restore-s3 --latest --only workflows -y
`,
    folder: `
Examples (using [backup_n8n].container unless --container is supplied):
  # List available n8n backups in a folder:
  $ opsync n8n restore-folder --dir ./backups/n8n --list

  # Restore newest backup to n8n:
  $ opsync n8n restore-folder --dir ./backups/n8n --latest -y

  # Restore from a direct archive path:
  $ opsync n8n restore-folder --file ./backups/n8n/n8n_2026_09_22_12_00_00.tar.gz -y

  # Restore only workflows:
  $ opsync n8n restore-folder --dir ./backups/n8n --latest --only workflows -y
`,
};
