import type { BackupSource } from "./catalog";
import type { DatabaseMode } from "./db/client";

export type OutputFormat = "markdown" | "text" | "json";

export interface BackupPublication {
    status: "success" | "error";
    s3Label?: string;
    destFolder?: string;
    rolling: boolean;
    outputFile: string;
    monthlyCreated?: string;
    deletedDaily: string[];
    deletedMonthly: string[];
    durationMs: number;
    error?: string;
}

export interface BackupResult extends BackupPublication {
    dialect?: "mysql" | "pg";
    dbLabel: string;
    database: string;
    mode: DatabaseMode;
    gzip?: boolean;
}

export function formatDuration(ms: number): string {
    if (ms >= 60000) {
        const totalSecs = Math.round(ms / 1000);
        const minutes = Math.floor(totalSecs / 60);
        const seconds = totalSecs % 60;
        return `${minutes}m ${seconds}s`;
    }
    if (ms >= 1000) {
        return `${(ms / 1000).toFixed(1)}s`;
    }
    return `${ms}ms`;
}

function joinMarkdownLines(lines: string[]): string {
    return lines
        .map((line) => {
            const trimmed = line.trimEnd();
            return trimmed.length > 0 ? `${trimmed}  ` : "";
        })
        .join("\n");
}

function stripMarkdown(text: string): string {
    return text
        .split("\n")
        .map((line) => line.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/`([^`]+)`/g, "$1").trimEnd())
        .join("\n");
}

export function formatStorageKeySource(
    key: string,
    target: { s3Label?: string; baseDir?: string },
): string {
    const [folderTier, ...fileRest] = key.split("/");
    const fileOnly = fileRest.length > 0 ? fileRest.join("/") : undefined;
    if (target.s3Label) {
        return fileOnly
            ? `S3 [\`${target.s3Label}\`] folder \`${folderTier}\`, file \`${fileOnly}\``
            : `S3 [\`${target.s3Label}\`] file \`${key}\``;
    }
    if (target.baseDir) {
        return fileOnly
            ? `folder \`${target.baseDir}/${folderTier}\`, file \`${fileOnly}\``
            : `folder \`${target.baseDir}\`, file \`${key}\``;
    }
    return fileOnly ? `folder \`${folderTier}\`, file \`${fileOnly}\`` : `Local file \`${key}\``;
}

function formatPath(path: string, singleFileLabel = "file "): string {
    const slash = path.lastIndexOf("/");
    if (slash < 0) return `${singleFileLabel}\`${path}\``;
    const folder = path.slice(0, slash) || "/";
    return `folder \`${folder}\`, file \`${path.slice(slash + 1)}\``;
}

export function formatLocalPathSource(filePath: string): string {
    return formatPath(filePath, "Local file ");
}

export function describeSource(source: BackupSource): string {
    return "directFilePath" in source
        ? formatLocalPathSource(source.directFilePath)
        : formatStorageKeySource(source.key, source);
}

function quoteS3Labels(text: string): string {
    return text.replace(/S3\s*\[([^`\]]+)\]/g, "S3 [`$1`]");
}

/** CLI sources are already formatted. Also accept descriptions from earlier callers. */
export function formatSource(source: string): string {
    if (source.startsWith("Local file `") || source.startsWith("folder `")) return source;
    if (source.includes("folder `") && source.includes("file `")) return quoteS3Labels(source);
    if (/^S3\s*\[[^\]]+\]\s+file `/.test(source)) return quoteS3Labels(source);

    const s3 = source.match(/^S3\s*\[([^\]]+)\](?:\s*key)?\s*(?:\((.*?)\)|`([^`]+)`)$/);
    if (s3) {
        const label = s3[1]?.replaceAll("`", "").trim();
        const path = (s3[2] ?? s3[3] ?? "").trim();
        return `S3 [\`${label}\`] ${formatPath(path)}`;
    }

    const folder = source.match(/^Folder(?:\s*path)?\s*(?:\((.*?)\)|`([^`]+)`)$/i);
    if (folder) return formatPath((folder[1] ?? folder[2] ?? "").trim());

    const local = source.match(/^Local\s*file\s*(?:\((.*?)\)|`([^`]+)`)$/i);
    if (local) return `Local file \`${(local[1] ?? local[2] ?? "").trim()}\``;

    const quoted = source.match(/^`([^`]+)`$/);
    if (quoted) return formatPath(quoted[1]?.trim() ?? "");

    const named = source.match(/^(.*?)\s*\((.*?)\)$/);
    if (named) {
        const prefix = quoteS3Labels(named[1]?.trim() ?? "");
        const path = formatPath(named[2]?.trim() ?? "", "");
        return prefix ? `${prefix} ${path}` : path;
    }
    if (source.includes("/")) return formatPath(source.replaceAll("`", "").trim());
    if (source.includes("S3 [")) return quoteS3Labels(source);
    return source.includes("`") ? source : `\`${source}\``;
}

export function formatBackupReport(result: BackupResult, format: "markdown" | "text" = "markdown"): string {
    const icon = result.status === "success" ? "✅" : "❌";
    const gzipStr = result.gzip ? ", gzip" : "";
    const heading = `${icon} **${result.dialect === "pg" ? "pg_dump" : "mysqldump"}** \`${result.database}\` (${result.mode} mode${gzipStr})`;
    return formatPublication(heading, result, format);
}

function formatPublication(heading: string, result: BackupPublication, format: "markdown" | "text"): string {
    const dest = result.s3Label
        ? `S3 [\`${result.s3Label.replace(/`/g, "")}\`]`
        : result.destFolder
          ? `folder \`${result.destFolder.replace(/`/g, "")}\``
          : "local folder";

    const outputFile = result.outputFile.includes("`") ? result.outputFile : `\`${result.outputFile}\``;

    const lines = [
        `${heading} → ${dest}`,
        `- **Duration**: ${formatDuration(result.durationMs)}`,
        `- **Output**: ${outputFile}`,
    ];

    if (result.monthlyCreated) {
        const monthly = result.monthlyCreated.includes("`") ? result.monthlyCreated : `\`${result.monthlyCreated}\``;
        lines.push(`- **Monthly**: ${monthly} (created)`);
    }

    if (result.deletedDaily.length > 0) {
        lines.push("");
        lines.push(`🗑️  **Deleted daily files** (${result.deletedDaily.length}):`);
        for (const f of result.deletedDaily) {
            const formatted = f.includes("`") ? f : `\`${f}\``;
            lines.push(`- ${formatted}`);
        }
    }

    if (result.deletedMonthly.length > 0) {
        lines.push("");
        lines.push(`🗑️  **Deleted monthly files** (${result.deletedMonthly.length}):`);
        for (const f of result.deletedMonthly) {
            const formatted = f.includes("`") ? f : `\`${f}\``;
            lines.push(`- ${formatted}`);
        }
    }

    if (result.error) {
        lines.push(`- **Error**: ${result.error}`);
    }

    const markdown = `\n${joinMarkdownLines(lines)}`;
    return format === "text" ? stripMarkdown(markdown) : markdown;
}

function printReport<T extends { status: "success" | "error" }>(
    result: T, format: OutputFormat, render: (result: T, format: "markdown" | "text") => string,
): void {
    if (format === "json") {
        console.log(JSON.stringify(result, null, 2));
        return;
    }
    const text = render(result, format);
    if (result.status === "error") console.error(text);
    else console.log(text);
}

export function report(result: BackupResult, format: OutputFormat): void {
    printReport(result, format, formatBackupReport);
}

export interface RestoreResult {
    dialect?: "mysql" | "pg";
    status: "success" | "error";
    targetEnv: string;
    database: string;
    source: string;
    sizeMb?: number;
    durationMs: number;
    error?: string;
}

export function formatRestoreReport(result: RestoreResult, format: "markdown" | "text" = "markdown"): string {
    const icon = result.status === "success" ? "✅" : "❌";
    const statusText = result.status === "success" ? "" : " failed";
    const lines: string[] = [
        `${icon} **${result.dialect === "pg" ? "psql" : "mysql"}** restore \`${result.database}\`${statusText}`,
        `- **Duration**: ${formatDuration(result.durationMs)}`,
        `- **Source**: ${formatSource(result.source)}`,
    ];

    if (result.sizeMb !== undefined) {
        lines.push(`- **Size**: ${result.sizeMb} MB`);
    }

    if (result.error) {
        lines.push(`- **Error**: ${result.error}`);
    }

    const markdown = `\n${joinMarkdownLines(lines)}`;
    return format === "text" ? stripMarkdown(markdown) : markdown;
}

export function reportRestore(result: RestoreResult, format: OutputFormat): void {
    printReport(result, format, formatRestoreReport);
}

export interface N8nBackupResult extends BackupPublication {
    service: "n8n";
    container: string;
    gzip?: boolean;
    workflowsCount?: number;
    credentialsCount?: number;
    decrypted?: boolean;
}

export function formatN8nBackupReport(result: N8nBackupResult, format: "markdown" | "text" = "markdown"): string {
    const icon = result.status === "success" ? "✅" : "❌";
    const gzipStr = result.gzip === false ? ", uncompressed" : ", gzip";
    const encStr = result.decrypted ? ", decrypted" : ", encrypted";
    const itemsPart =
        result.workflowsCount !== undefined && result.credentialsCount !== undefined
            ? ` (${result.workflowsCount} workflows, ${result.credentialsCount} credentials${encStr}${gzipStr})`
            : ` (${gzipStr.slice(2)})`;

    return formatPublication(`${icon} **n8n** backup \`${result.container}\`${itemsPart}`, result, format);
}

export function reportN8n(result: N8nBackupResult, format: OutputFormat): void {
    printReport(result, format, formatN8nBackupReport);
}

export interface N8nRestoreResult {
    status: "success" | "error";
    service: "n8n";
    container: string;
    source: string;
    workflowsCount?: number;
    credentialsCount?: number;
    durationMs: number;
    error?: string;
}

export function formatN8nRestoreReport(result: N8nRestoreResult, format: "markdown" | "text" = "markdown"): string {
    const icon = result.status === "success" ? "✅" : "❌";
    const statusText = result.status === "success" ? "" : " failed";
    const itemsPart =
        result.workflowsCount !== undefined || result.credentialsCount !== undefined
            ? ` (${result.workflowsCount ?? 0} workflows, ${result.credentialsCount ?? 0} credentials)`
            : "";

    const lines: string[] = [
        `${icon} **n8n** restore \`${result.container}\`${itemsPart}${statusText}`,
        `- **Duration**: ${formatDuration(result.durationMs)}`,
        `- **Source**: ${formatSource(result.source)}`,
    ];

    if (result.error) {
        lines.push(`- **Error**: ${result.error}`);
    }

    const markdown = `\n${joinMarkdownLines(lines)}`;
    return format === "text" ? stripMarkdown(markdown) : markdown;
}

export function reportN8nRestore(result: N8nRestoreResult, format: OutputFormat): void {
    printReport(result, format, formatN8nRestoreReport);
}
