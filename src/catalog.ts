import { isAbsolute } from "node:path";
import { assertSafePathSegment } from "./files";
import type { StorageAdapter } from "./storage";

export const DB_EXTENSIONS = [".sql", ".sql.gz"];
export const N8N_ARCHIVE_EXTENSIONS = [".tar", ".tar.gz"];

export function normalizePrefix(raw: string): string {
    assertSafePathSegment(raw, "Backup prefix");
    return raw.endsWith("_") ? raw : `${raw}_`;
}

export function formatTimestamp(date = new Date()): string {
    return date.toISOString().slice(0, 19).replace(/[-T:]/g, "_");
}

export function backupFilename(prefix: string, family: "sql" | "tar", gzip: boolean): string {
    const now = new Date();
    const id = Bun.randomUUIDv7("hex", now.getTime()).replaceAll("-", "");
    return `${normalizePrefix(prefix)}${formatTimestamp(now)}_${id}.${family}${gzip ? ".gz" : ""}`;
}

export function escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const MONTH = String.raw`\d{4}_\d{2}`;
const TIME = String.raw`\d{2}_\d{2}_\d{2}`;
const SUFFIX = "(?:_[a-f0-9]+)?";

export function dailyBackupPattern(prefix: string, family?: "sql" | "tar"): RegExp {
    return new RegExp(`^${escapeRegex(prefix)}${MONTH}_\\d{2}_${TIME}${SUFFIX}\\.${family ?? "(?:sql|tar)"}(?:\\.gz)?$`);
}

export function monthlyBackupPattern(prefix: string, family?: "sql" | "tar"): RegExp {
    return new RegExp(`^${escapeRegex(prefix)}${MONTH}\\.${family ?? "(?:sql|tar)"}(?:\\.gz)?$`);
}

export function backupFilenamePattern(prefix: string, extensions = DB_EXTENSIONS): RegExp {
    const date = `${MONTH}(?:_\\d{2}(?:_${TIME})?)?${SUFFIX}`;
    const stem = prefix ? `^${escapeRegex(prefix)}${date}` : "";
    return new RegExp(`${stem}(?:${extensions.map(escapeRegex).join("|")})$`);
}

export function matchesBackupFilename(filename: string, prefix: string, extensions = DB_EXTENSIONS): boolean {
    return backupFilenamePattern(prefix, extensions).test(filename);
}

// UUIDv7 sorts by creation time. Within one second, rank the new format
// ahead of legacy random IDs, whose order can only be deterministic.
function sortKey(key: string): string {
    const name = key.slice(key.lastIndexOf("/") + 1);
    return name.replace(/_([a-f0-9]{32})(?=\.(?:sql|tar)(?:\.gz)?$)/, "_z$1");
}

export function newestFirst(a: string, b: string): number {
    const left = sortKey(a);
    const right = sortKey(b);
    return left === right ? 0 : left > right ? -1 : 1;
}

export interface BackupFileEntry {
    key: string;
    folder: string;
    filename: string;
    isGzip: boolean;
}

async function entries(storage: StorageAdapter, folder: string, prefix: string, extensions: string[]): Promise<BackupFileEntry[]> {
    const base = folder ? `${folder}/` : "";
    const pattern = backupFilenamePattern(prefix, extensions);
    const keys = await storage.list(base + prefix);
    const files: BackupFileEntry[] = [];
    for (const key of keys) {
        const filename = key.slice(base.length);
        if (!key.startsWith(base) || filename.includes("/") || !pattern.test(filename)) continue;
        files.push({ key, folder: folder || "root", filename, isGzip: filename.endsWith(".gz") });
    }
    return files.sort((a, b) => newestFirst(a.filename, b.filename));
}

export async function listBackups(
    storage: StorageAdapter, prefix = "", folders: { daily?: string; monthly?: string } = {}, extensions = DB_EXTENSIONS,
): Promise<BackupFileEntry[]> {
    const [daily, monthly] = await Promise.all([
        entries(storage, assertSafePathSegment(folders.daily ?? "daily", "Daily folder"), prefix, extensions),
        entries(storage, assertSafePathSegment(folders.monthly ?? "monthly", "Monthly folder"), prefix, extensions),
    ]);
    return [...daily, ...monthly];
}

export function listRootBackups(storage: StorageAdapter, prefix = "", extensions = DB_EXTENSIONS) {
    return entries(storage, "", prefix, extensions);
}

export async function findLatestBackup(storage: StorageAdapter, folder = "daily", prefix = "", extensions = DB_EXTENSIONS) {
    return (await entries(storage, assertSafePathSegment(folder, "Backup folder"), prefix, extensions))[0]?.key;
}

export async function resolveLatestBackupKey(
    storage: StorageAdapter,
    prefix: string,
    opts: { folder?: string; dailyFolder: string },
    extensions: string[],
): Promise<string | undefined> {
    if (!prefix) throw new Error("--latest requires a nonempty --file-prefix. Use --list to browse all backups.");
    if (opts.folder) return findLatestBackup(storage, opts.folder, prefix, extensions);
    const [daily, root] = await Promise.all([
        findLatestBackup(storage, opts.dailyFolder, prefix, extensions),
        listRootBackups(storage, prefix, extensions),
    ]);
    const rootKey = root[0]?.key;
    if (!daily || !rootKey) return daily ?? rootKey;
    return newestFirst(rootKey, daily) <= 0 ? rootKey : daily;
}

export type BackupSource =
    | { directFilePath: string }
    | { storage: StorageAdapter; key: string; s3Label?: string; baseDir?: string };

export async function resolveBackupSource(
    target: { storage?: StorageAdapter; baseDir?: string; s3Label?: string },
    opts: { file?: string; latest?: boolean; folder?: string; dailyFolder: string },
    prefix: string,
    extensions: string[],
): Promise<BackupSource> {
    const { file, latest } = opts;
    if (!file && !latest) throw new Error("Specify --latest, --file <key>, or --list.");
    if (file && !target.s3Label && (!target.storage || isAbsolute(file) || /^\.\.?\//.test(file))) {
        if (!(await Bun.file(file).exists())) throw new Error(`Backup file '${file}' not found.`);
        return { directFilePath: file };
    }
    if (!target.storage) throw new Error("Configure a backup directory with --dir or specify a direct file path.");
    const key = file || await resolveLatestBackupKey(target.storage, prefix, opts, extensions);
    if (!key) throw new Error(`No backups found matching prefix '${prefix}'. Use --list to view available backups.`);
    return { ...target, storage: target.storage, key };
}
