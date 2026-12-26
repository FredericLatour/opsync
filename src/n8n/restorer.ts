import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { z } from "zod";
import { type BackupSource, N8N_ARCHIVE_EXTENSIONS, normalizePrefix, resolveBackupSource } from "../catalog";
import { describeSource } from "../reporter";
import { type ContainerInfo, dockerExecArgs, n8nImportScript, runDocker } from "../docker";
import { copyPrivateFile, writePrivateFile, writePrivateStream } from "../files";
import { getStreamFromStorage, type StorageAdapter } from "../storage";
import { type N8nManifest, resolveN8nContainer } from "./dumper";

export { N8N_ARCHIVE_EXTENSIONS } from "../catalog";

export interface N8nRestoreOptions {
    source?: BackupSource;
    storage?: StorageAdapter;
    /** Label describing the source storage backend (e.g. `S3 [prod]` or `folder /backups`). */
    s3Label?: string;
    sourceBaseDir?: string;
    /** Explicit local filesystem archive path (bypasses `storage`). */
    directFilePath?: string;
    container?: string | ContainerInfo;
    user?: string;
    file?: string;
    latest?: boolean;
    folder?: string;
    dailyFolder?: string;
    filePrefix?: string;
    only?: "workflows" | "credentials";
    localDir: string;
}

export interface N8nRestoreExecutionResult {
    container: string;
    source: string;
    workflowsCount?: number;
    credentialsCount?: number;
    durationMs: number;
    manifest?: N8nManifest;
}

/**
 * Extracts a .tar.gz or .tar n8n archive into the target directory.
 */
export async function unpackN8nArchive(archivePath: string, destDir: string): Promise<void> {
    await mkdir(destDir, { recursive: true, mode: 0o700 });
    // Extract only named payloads to stdout, then write our own regular files.
    // Never let tar materialize archive paths, symlinks or hard links on disk.
    const listing = await $`tar -tf ${archivePath}`.quiet().nothrow();
    if (listing.exitCode !== 0) throw new Error("Failed to unpack n8n archive: invalid tar file");
    const names = listing.stdout.toString().trim().split("\n").filter(Boolean);
    if (names.length === 0) {
        throw new Error("Invalid n8n archive: archive is empty");
    }
    const allowed = new Set(["workflows.json", "credentials.json", "manifest.json"]);
    if (names.some((name) => !allowed.has(name)) || new Set(names).size !== names.length) {
        throw new Error("Invalid n8n archive: unexpected or duplicate entries");
    }
    const types = await $`tar -tvf ${archivePath}`.quiet().nothrow();
    if (
        types.exitCode !== 0 ||
        types.stdout
            .toString()
            .trim()
            .split("\n")
            .filter(Boolean)
            .some((line) => !line.startsWith("-"))
    ) {
        throw new Error("Invalid n8n archive: only regular files are allowed");
    }
    for (const name of names) {
        const result = await $`tar -xOf ${archivePath} ${name}`.quiet().nothrow();
        if (result.exitCode !== 0) throw new Error(`Failed to read ${name} from n8n archive`);
        await writePrivateFile(join(destDir, name), result.stdout);
    }
}

const workflowSchema = z.object({
    name: z.string().min(1),
    nodes: z.array(z.object({})),
    connections: z.record(z.string(), z.unknown()),
});
const credentialSchema = z.object({
    name: z.string().min(1),
    type: z.string().min(1),
    data: z.union([z.string().min(1), z.record(z.string(), z.unknown())]),
});
const manifestSchema = z.object({
    service: z.literal("n8n"),
    version: z.literal("1.0"),
    workflowsCount: z.number().int().nonnegative(),
    credentialsCount: z.number().int().nonnegative(),
});

async function readManifest(path: string): Promise<N8nManifest | undefined> {
    const file = Bun.file(path);
    if (!(await file.exists())) return undefined;
    const value = await file.json().catch(() => undefined);
    if (!manifestSchema.safeParse(value).success) throw new Error("Invalid or unsupported n8n manifest.");
    return value;
}

async function readItems(path: string | undefined, kind: "workflows" | "credentials", count?: number) {
    if (!path) return undefined;
    const items: unknown = await Bun.file(path).json().catch(() => undefined);
    const schema = kind === "workflows" ? workflowSchema : credentialSchema;
    if (!Array.isArray(items) || items.some((item) => !schema.safeParse(item).success)) {
        throw new Error(`Invalid n8n ${kind} payload.`);
    }
    if (count !== undefined && count !== items.length) {
        throw new Error(`n8n ${kind} count differs from the archive manifest.`);
    }
    // Preserve all export fields, including ones unknown to this version.
    return items;
}

export class PartialImportError extends Error {
    constructor(readonly credentialsCount: number, cause: unknown) {
        super(`${credentialsCount} credentials already imported. Workflow import failed. ${String(cause)}`, { cause });
    }
}

export async function importN8nData(opts: {
    container: string;
    user?: string;
    workflowsJsonPath?: string;
    credentialsJsonPath?: string;
    manifest?: N8nManifest;
}): Promise<{ workflowsCount?: number; credentialsCount?: number }> {
    const workflows = await readItems(opts.workflowsJsonPath, "workflows", opts.manifest?.workflowsCount);
    const credentials = await readItems(opts.credentialsJsonPath, "credentials", opts.manifest?.credentialsCount);
    async function importItems(kind: "workflow" | "credentials", items?: unknown[]) {
        if (!items?.length) return;
        await runDocker(dockerExecArgs(opts, ["sh", "-c", n8nImportScript(kind)]), JSON.stringify(items));
    }

    // Workflows can reference credentials. The two native imports are not atomic.
    await importItems("credentials", credentials);
    try {
        await importItems("workflow", workflows);
    } catch (error) {
        if (credentials?.length) throw new PartialImportError(credentials.length, error);
        throw error;
    }
    return { workflowsCount: workflows?.length, credentialsCount: credentials?.length };
}

export async function restoreN8n(opts: N8nRestoreOptions): Promise<N8nRestoreExecutionResult> {
    const start = Date.now();
    const container = await resolveN8nContainer(opts.container);
    const source = opts.source ?? (opts.directFilePath
        ? { directFilePath: opts.directFilePath }
        : await resolveBackupSource(
            { storage: opts.storage, s3Label: opts.s3Label, baseDir: opts.sourceBaseDir },
            { ...opts, dailyFolder: opts.dailyFolder ?? "daily" },
            opts.filePrefix === "" ? "" : normalizePrefix(opts.filePrefix ?? "n8n"),
            N8N_ARCHIVE_EXTENSIONS,
        ));

    // Staging and extraction
    await mkdir(opts.localDir, { recursive: true, mode: 0o700 });
    const stagingDir = await mkdtemp(join(opts.localDir, "restore_"));
    const archivePath = join(stagingDir, "backup_archive.tar");

    try {
        if ("directFilePath" in source) {
            await copyPrivateFile(source.directFilePath, archivePath);
        } else {
            const storageKey = source.key;
            const { stream, sizeBytes } = await getStreamFromStorage(source.storage, storageKey);
            if (sizeBytes === 0) {
                await stream.cancel().catch(() => {});
                throw new Error(`Backup file '${storageKey}' is empty.`);
            }
            await writePrivateStream(archivePath, stream);
            if (Bun.file(archivePath).size === 0) {
                throw new Error(`Backup file '${storageKey}' is empty or could not be retrieved.`);
            }
        }

        await unpackN8nArchive(archivePath, stagingDir);

        const manifest = await readManifest(join(stagingDir, "manifest.json"));
        const wfPath = opts.only === "credentials" ? undefined : join(stagingDir, "workflows.json");
        const credPath = opts.only === "workflows" ? undefined : join(stagingDir, "credentials.json");

        const counts = await importN8nData({
            container: container.id,
            user: opts.user,
            manifest,
            workflowsJsonPath: wfPath,
            credentialsJsonPath: credPath,
        });

        return {
            container: container.name,
            source: describeSource(source),
            workflowsCount: counts.workflowsCount,
            credentialsCount: counts.credentialsCount,
            durationMs: Date.now() - start,
            manifest,
        };
    } finally {
        await rm(stagingDir, { recursive: true, force: true });
    }
}
