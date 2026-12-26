import type { ReadableStreamDefaultReader, ReadableWritablePair } from "node:stream/web";
import type { DbConfig } from "../config";
import type { ContainerInfo } from "../docker";
import { buildRestoreCommand, type DatabaseDialect, resolveDbContainer, runDatabaseCommand, streamDatabaseRestore } from "./client";

export { type BackupFileEntry, findLatestBackup, listBackups, listRootBackups, matchesBackupFilename } from "../catalog";

export type RestoreExecutionOptions = {
    targetDb: DbConfig;
    container?: string | ContainerInfo;
} & ({ sqlData: Uint8Array; sqlStream?: never } | { sqlStream: ReadableStream<Uint8Array>; sqlData?: never });

const MYSQL_RESTORE_HEADER = new TextEncoder().encode(
    "SET autocommit=0;\nSET FOREIGN_KEY_CHECKS = 0;\nSET UNIQUE_CHECKS = 0;\n",
);
const MYSQL_RESTORE_FOOTER = new TextEncoder().encode(
    "\nSET UNIQUE_CHECKS = 1;\nSET FOREIGN_KEY_CHECKS = 1;\nCOMMIT;\n",
);

/**
 * Detects gzip compression, decompresses if necessary, and wraps the SQL with
 * MySQL bulk performance optimizations (foreign keys / unique checks disabled, autocommit deferred).
 */
export function prepareRestoreSql(rawBytes: Uint8Array, dialect: DatabaseDialect = "mysql"): Uint8Array {
    const isGzip = rawBytes.length >= 2 && rawBytes[0] === 0x1f && rawBytes[1] === 0x8b;
    const sqlBytes = isGzip ? Bun.gunzipSync(Buffer.from(rawBytes)) : rawBytes;

    if (!sqlBytes.byteLength) throw new Error("SQL backup is empty.");
    if (dialect === "pg") return sqlBytes;

    const totalLength = MYSQL_RESTORE_HEADER.length + sqlBytes.length + MYSQL_RESTORE_FOOTER.length;
    const result = new Uint8Array(totalLength);
    result.set(MYSQL_RESTORE_HEADER, 0);
    result.set(sqlBytes, MYSQL_RESTORE_HEADER.length);
    result.set(MYSQL_RESTORE_FOOTER, MYSQL_RESTORE_HEADER.length + sqlBytes.length);

    return result;
}

/**
 * Streaming equivalent of `prepareRestoreSql`: inspects the first two bytes for gzip magic,
 * decompresses on the fly when compressed, and wraps MySQL streams with header/footer statements.
 */
export function prepareRestoreSqlStream(
    rawStream: ReadableStream<Uint8Array>,
    dialect: DatabaseDialect = "mysql",
): ReadableStream<Uint8Array> {
    const raw = rawStream.getReader();
    let payload: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let started = false;
    let cancelled = false;
    return new ReadableStream<Uint8Array>({
        async start() {
            // Peek across arbitrary boundaries, then feed the same bytes through
            // the decoder. Cancellation must also interrupt a pending first read.
            const chunks: Uint8Array[] = [];
            let size = 0;
            try {
                while (size < 2 && !cancelled) {
                    const { done, value } = await raw.read();
                    if (done) break;
                    if (value.length) chunks.push(value);
                    size += value.length;
                }
            } finally {
                raw.releaseLock();
            }
            if (cancelled) return;
            const gzip = chunks[0]?.[0] === 0x1f && (chunks[0]?.[1] ?? chunks[1]?.[0]) === 0x8b;
            const replay = new TransformStream<Uint8Array, Uint8Array>({
                start(controller) {
                    for (const chunk of chunks) controller.enqueue(chunk);
                },
            });
            const bytes = rawStream.pipeThrough(replay);
            // DecompressionStream accepts BufferSource, including every chunk passed here.
            const decoded = gzip
                ? bytes.pipeThrough(new DecompressionStream("gzip") as ReadableWritablePair<Uint8Array, Uint8Array>)
                : bytes;
            payload = decoded.getReader();
        },
        async pull(controller) {
            if (!payload) return;
            const { done, value } = await payload.read();
            if (cancelled) return;
            if (done) {
                if (!started) throw new Error("SQL backup is empty.");
                if (dialect === "mysql") controller.enqueue(MYSQL_RESTORE_FOOTER);
                controller.close();
                return;
            }
            if (!value.length) return;
            if (!started && dialect === "mysql") controller.enqueue(MYSQL_RESTORE_HEADER);
            started = true;
            controller.enqueue(value);
        },
        cancel(reason) {
            cancelled = true;
            return payload ? payload.cancel(reason) : raw.cancel(reason);
        },
    });
}

/** Execute the selected native importer; input already has any backend-specific preparation. */
export async function executeRestore(opts: RestoreExecutionOptions): Promise<void> {
    const container = await resolveDbContainer(opts.targetDb, opts.container);
    const plan = buildRestoreCommand(opts.targetDb, container?.id);
    if (opts.sqlStream) {
        await streamDatabaseRestore(plan, opts.sqlStream);
        return;
    }
    if (opts.sqlData) {
        await runDatabaseCommand(plan, opts.sqlData);
        return;
    }
    throw new Error("executeRestore requires either sqlStream or sqlData.");
}
