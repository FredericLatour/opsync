import { type Command, Option } from "commander";
import type { OutputFormat } from "../reporter";
import { LocalStorage, S3Storage, type StorageAdapter } from "../storage";
import { type CliContext, requireS3Profile } from "./context";

export const DB_CONTAINER_HELP =
    "Run the database client in a running container by name, ID, or quoted * glob (defaults to [db.<label>].container)";
export const N8N_CONTAINER_HELP =
    "Running n8n container name, ID, or quoted * glob (required for backups and restores unless set in [backup_n8n].container)";

export const backends = ["s3", "folder"] as const;
export type Backend = typeof backends[number];
export type Service = "db" | "n8n";

export interface StorageOptions {
    dir?: string;
    s3?: string;
    s3Prefix?: string;
    tmpDir?: string;
    container?: string;
    filePrefix?: string;
    format: OutputFormat;
}

export interface StorageTarget {
    storage?: StorageAdapter;
    s3Label?: string;
    baseDir?: string;
    tmpDir: string;
}

export function addStorageOptions(cmd: Command, backend: Backend, service: Service, operation: "backup" | "restore") {
    const n8n = service === "n8n";
    const section = n8n ? "backup_n8n" : `backup_${backend}`;
    if (backend === "s3") {
        cmd.option("--s3 <label>", `S3 profile (defaults to [${section}].s3${n8n ? " or [backup_s3].s3" : ""})`)
            .option("--s3-prefix <path>", `Key prefix in the bucket (defaults to [${section}].prefix)`);
    } else {
        cmd.option("--dir <path>", `Backup directory (defaults to [${section}].dir)`);
    }
    if ((n8n && operation === "restore") || (backend === "s3" && operation === "backup")) {
        cmd.option("--tmp-dir <path>", `Local staging directory (defaults to [${section}].tmp_dir)`);
    }
    if (n8n) cmd.option("--user <uid-or-name>", "User inside the n8n container (defaults to its configured user)");
    const prefix = n8n ? "n8n_" : operation === "backup" ? "database name or selected tables" : "target database name";
    return cmd.option("-c, --container <selector>", n8n ? N8N_CONTAINER_HELP : DB_CONTAINER_HELP)
        .option("--file-prefix <prefix>", `Backup filename prefix (defaults to ${prefix})`)
        .addOption(new Option("--format <format>", "Output reporting format").choices(["markdown", "json", "text"]).default("markdown"));
}

export function resolveStorage(ctx: CliContext, backend: Backend, service: Service, opts: StorageOptions): StorageTarget {
    const { backup_s3, backup_folder, backup_n8n } = ctx.settings;
    const n8n = service === "n8n";
    const defaults = n8n ? backup_n8n : backup_s3;
    const tmpDir = opts.tmpDir ?? defaults.tmp_dir;
    if (backend === "folder") {
        const baseDir = opts.dir ?? (n8n ? backup_n8n.dir : backup_folder.dir);
        return { baseDir, storage: baseDir ? new LocalStorage(baseDir) : undefined, tmpDir };
    }
    const { label, config } = requireS3Profile(ctx, opts.s3 ?? defaults.s3 ?? backup_s3.s3,
        n8n ? "'s3' in [backup_n8n] or [backup_s3]" : "'s3' in [backup_s3]");
    return { storage: new S3Storage(config, opts.s3Prefix ?? defaults.prefix), s3Label: label, tmpDir };
}

export { resolveLatestBackupKey } from "../catalog";
