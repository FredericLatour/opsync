import type { Command } from "commander";
import {
    type BackupFileEntry, type BackupSource, DB_EXTENSIONS, listBackups, listRootBackups,
    N8N_ARCHIVE_EXTENSIONS, normalizePrefix, resolveBackupSource,
} from "../catalog";
import type { RollingConfig } from "../config";
import type { OutputFormat } from "../reporter";
import type { StorageAdapter } from "../storage";
import type { Backend, Service, StorageOptions, StorageTarget } from "./shared";

export interface RestoreOptions extends StorageOptions {
    file?: string;
    latest?: boolean;
    folder?: string;
    list?: boolean;
    yes?: boolean;
}

export function addRestoreOptions(cmd: Command, backend: Backend) {
    return cmd.option("--latest", "Restore the newest matching backup from the root or daily folder")
        .option("--folder <folder>", "Limit --latest to a specific folder, e.g. monthly")
        .option("--file <key-or-path>", backend === "s3" ? "Key relative to the S3 prefix" : "Key relative to --dir, or an explicit ./ or absolute path")
        .option("--list", "List matching backups and exit")
        .option("-y, --yes", "Skip interactive confirmation");
}

/** Resolve once before confirmation. Listing needs neither a client nor a running container. */
export async function selectBackup(
    target: StorageTarget, opts: RestoreOptions, rolling: RollingConfig, service: Service, fallback: string,
): Promise<BackupSource | undefined> {
    const prefix = opts.filePrefix === "" ? "" : normalizePrefix(opts.filePrefix ?? fallback);
    const extensions = service === "db" ? DB_EXTENSIONS : N8N_ARCHIVE_EXTENSIONS;
    if (opts.list) {
        if (!target.storage) throw new Error("Specify --dir or configure a backup directory to list backups.");
        const backups = await collectBackups(target.storage, prefix, rolling, extensions);
        const noun = service === "db" ? "backups" : "n8n backups";
        printBackupList(backups, { format: opts.format, prefix, noun });
        return undefined;
    }
    return resolveBackupSource(target, { ...opts, dailyFolder: rolling.daily }, prefix, extensions);
}

export async function collectBackups(
    storage: StorageAdapter,
    prefix: string,
    folders: { daily: string; monthly: string },
    extensions: string[],
): Promise<BackupFileEntry[]> {
    const [tiered, root] = await Promise.all([
        listBackups(storage, prefix, folders, extensions),
        listRootBackups(storage, prefix, extensions),
    ]);
    return [...root, ...tiered];
}

export function printBackupList(
    backups: BackupFileEntry[],
    opts: {
        format: OutputFormat;
        prefix: string;
        noun: string;
    },
): void {
    if (opts.format === "json") {
        console.log(JSON.stringify(backups, null, 2));
        return;
    }
    if (backups.length === 0) {
        console.log(`ℹ️  No ${opts.noun} found matching prefix '${opts.prefix}'.`);
        return;
    }
    if (opts.format === "text") {
        console.log(`Available ${opts.noun} (${backups.length}):`);
        for (const b of backups) {
            const gzTag = b.isGzip ? " [gzip]" : "";
            console.log(`  - [${b.folder}] ${b.filename}${gzTag}`);
        }
        return;
    }
    console.log(`📦 **Available ${opts.noun}** (${backups.length}):  `);
    for (const b of backups) {
        const gzTag = b.isGzip ? " [gzip]" : "";
        console.log(`  - [\`${b.folder}\`] \`${b.filename}\`${gzTag}  `);
    }
}
