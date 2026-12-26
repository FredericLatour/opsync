import { dailyBackupPattern, monthlyBackupPattern, newestFirst } from "./catalog";
import { assertSafePathSegment } from "./files";
import { putFileToStorage, type StorageAdapter } from "./storage";

export interface RollingOptions {
    /** Filename prefix used to scope listing/pruning (e.g. "mydb_"). */
    prefix: string;
    keepLast: number;
    keepMonths: number;
    storage: StorageAdapter;
    /** The local path of the processed dump file to upload/move. */
    localPath: string;
    /** The filename (no directory) of the processed dump file. */
    filename: string;
    /** Subfolder or key prefix for daily backups (default: "daily"). */
    dailyFolder?: string;
    /** Subfolder or key prefix for monthly backups (default: "monthly"). */
    monthlyFolder?: string;
}

export interface RollingResult {
    /** Key/path where the file now lives in daily/. */
    dailyKey: string;
    /** Key/path of the monthly file, if newly created this run. */
    monthlyCreated?: string;
    deletedDaily: string[];
    deletedMonthly: string[];
}

export { backupFilenamePattern, dailyBackupPattern, monthlyBackupPattern, escapeRegex } from "./catalog";

export class RollingError extends Error {
    constructor(cause: unknown, readonly progress: RollingResult) {
        super(cause instanceof Error ? cause.message : String(cause), { cause });
    }
}

async function prune(
    storage: StorageAdapter, folder: string, pattern: RegExp, limit: number, deleted: string[], protectedKey?: string,
): Promise<void> {
    const base = `${folder}/`;
    const candidates = (await storage.list(base))
        .filter((key) => key !== protectedKey && key.startsWith(base) && pattern.test(key.slice(base.length)))
        .sort(newestFirst);
    // Reserve a slot even if an eventually consistent listing omits this publication.
    for (const key of candidates.slice(limit - (protectedKey ? 1 : 0))) {
        await storage.delete(key);
        deleted.push(key);
    }
}

/**
 * Apply daily/monthly rolling retention.
 *
 * Works identically on LocalStorage and S3Storage via the StorageAdapter interface.
 */
export async function applyRolling(opts: RollingOptions): Promise<RollingResult> {
    const { prefix, keepLast, keepMonths, storage, localPath, filename } = opts;
    const dailyFolder = assertSafePathSegment(opts.dailyFolder ?? "daily", "Daily folder");
    const monthlyFolder = assertSafePathSegment(opts.monthlyFolder ?? "monthly", "Monthly folder");
    if (!Number.isInteger(keepLast) || keepLast < 1 || !Number.isInteger(keepMonths) || keepMonths < 0) {
        throw new Error("Retention counts must be integers: keepLast >= 1 and keepMonths >= 0");
    }
    if (dailyFolder === monthlyFolder) throw new Error("Daily and monthly folders must be different");
    const family = /\.tar(?:\.gz)?$/.test(filename) ? "tar" : "sql";
    const dailyPattern = dailyBackupPattern(prefix, family);
    const monthlyPattern = monthlyBackupPattern(prefix, family);
    if (!dailyPattern.test(filename)) throw new Error("Backup filename does not match its retention prefix");

    await storage.mkdir(dailyFolder);
    if (keepMonths) await storage.mkdir(monthlyFolder);
    const dailyKey = `${dailyFolder}/${filename}`;
    await putFileToStorage(storage, dailyKey, localPath);
    const progress: RollingResult = { dailyKey, deletedDaily: [], deletedMonthly: [] };
    try {
        await prune(storage, dailyFolder, dailyPattern, keepLast, progress.deletedDaily, dailyKey);
        if (keepMonths) {
            const month = new Date().toISOString().slice(0, 7).replace("-", "_");
            const stem = `${monthlyFolder}/${prefix}${month}`;
            const existing = await storage.list(stem);
            const current = existing.find((key) => key.startsWith(stem) && monthlyPattern.test(key.slice(monthlyFolder.length + 1)));
            if (!current) {
                const key = `${stem}.${family}${filename.endsWith(".gz") ? ".gz" : ""}`;
                await putFileToStorage(storage, key, localPath);
                progress.monthlyCreated = key;
            }
            await prune(storage, monthlyFolder, monthlyPattern, keepMonths, progress.deletedMonthly, current ?? progress.monthlyCreated);
        }
        return progress;
    } catch (error) {
        throw new RollingError(error, progress);
    }
}
