import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Command } from "commander";
import type { RollingConfig } from "../config";
import type { BackupPublication } from "../reporter";
import { applyRolling, RollingError, type RollingResult } from "../rolling";
import { putFileToStorage } from "../storage";
import type { StorageOptions, StorageTarget } from "./shared";

export interface BackupOptions extends StorageOptions {
    gzip: boolean;
    rolling: boolean;
}

export function addBackupOptions(cmd: Command) {
    return cmd.option("--no-gzip", "Do not compress the backup")
        .option("--rolling", "Apply daily/monthly rolling retention", false);
}

function publishedFiles(progress: RollingResult, dir?: string) {
    const path = (key: string) => dir ? join(dir, key) : key;
    return {
        outputFile: path(progress.dailyKey),
        monthlyCreated: progress.monthlyCreated ? path(progress.monthlyCreated) : undefined,
        deletedDaily: progress.deletedDaily.map(path),
        deletedMonthly: progress.deletedMonthly.map(path),
    };
}

/** One-shot local backups are already atomic. All other destinations use a private staging directory. */
export async function publishBackup<T extends { filename: string; finalPath: string }>(
    target: StorageTarget,
    prefix: string,
    retention: RollingConfig | undefined,
    dump: (dir: string) => Promise<T>,
): Promise<{ result: BackupPublication; dump?: T }> {
    const { baseDir, s3Label, storage } = target;
    if (!storage) throw new Error("No destination folder specified. Use --dir or configure the backup directory.");
    const start = Date.now();
    const result: BackupPublication = {
        status: "success", rolling: Boolean(retention), s3Label, destFolder: baseDir,
        outputFile: baseDir ?? target.tmpDir, deletedDaily: [], deletedMonthly: [], durationMs: 0,
    };
    const parent = baseDir ?? target.tmpDir;
    let staging: string | undefined;
    let file: T | undefined;
    try {
        if (retention || s3Label) {
            await mkdir(parent, { recursive: true, mode: 0o700 });
            staging = await mkdtemp(join(parent, ".opsync-stage-"));
        }
        file = await dump(staging ?? parent);
        if (retention) {
            const progress = await applyRolling({
                storage, prefix, localPath: file.finalPath, filename: file.filename,
                keepLast: retention.keep_last, keepMonths: retention.keep_months,
                dailyFolder: retention.daily, monthlyFolder: retention.monthly,
            });
            Object.assign(result, publishedFiles(progress, baseDir));
        } else if (s3Label) {
            await putFileToStorage(storage, file.filename, file.finalPath);
            result.outputFile = file.filename;
        } else {
            result.outputFile = file.finalPath;
        }
    } catch (error) {
        if (error instanceof RollingError) Object.assign(result, publishedFiles(error.progress, baseDir));
        result.status = "error";
        result.error = String(error);
    } finally {
        if (staging) await rm(staging, { recursive: true, force: true });
        result.durationMs = Date.now() - start;
    }
    return { result, dump: file };
}
