import { basename } from "node:path";
import type { Command } from "commander";
import { type DbConfig, loadSettings, type S3Config, type Settings } from "../config";

export interface CliContext {
    settings: Settings;
    configDisplayName: string;
}

const state: { ctx?: CliContext } = {};

export function getCliContext(): CliContext {
    if (!state.ctx) {
        throw new Error("CLI settings have not been initialized.");
    }
    return state.ctx;
}

export async function initializeCliContext(configPath: string | undefined, actionCommand: Command): Promise<void> {
    const result = await loadSettings(configPath);
    if (result.status === "not_found") {
        throw new Error(
            `Configuration not found. Copy opsync-example.toml to opsync.toml or use --config <path>. Searched: ${result.searchedPaths.join(", ")}`,
        );
    }
    if (result.status === "parse_error") {
        // TOML parser diagnostics may contain the line holding a secret.
        throw new Error(`Cannot read or parse TOML configuration: ${result.path}`);
    }
    if (result.status === "validation_error") {
        throw new Error(
            `Invalid configuration: ${result.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`,
        );
    }
    state.ctx = {
        settings: result.data,
        configDisplayName: basename(result.path),
    };
    if (actionCommand.opts().format !== "json") {
        console.error(`Loaded settings from: ${result.path}`);
    }
}

export function ensureDbConfig(ctx: CliContext, dbConfig: string): DbConfig {
    const config = ctx.settings.db[dbConfig];
    if (!config) {
        throw new Error(
            `Database '${dbConfig}' is not defined in ${ctx.configDisplayName}. Available options: ${Object.keys(ctx.settings.db).join(", ") || "none"}`,
        );
    }
    return config;
}

export function requireS3Profile(
    ctx: CliContext,
    label: string | undefined,
    tomlHint: string,
): { label: string; config: S3Config } {
    const available = Object.keys(ctx.settings.s3).join(", ") || "none";
    if (!label) {
        throw new Error(
            `No S3 profile specified. Use --s3 <profile> or define ${tomlHint} in ${ctx.configDisplayName}. Available profiles: ${available}`,
        );
    }
    const config = ctx.settings.s3[label];
    if (!config) throw new Error(`S3 profile '${label}' is not defined in ${ctx.configDisplayName}. Available profiles: ${available}`);
    return { label, config };
}

export class ActionCancelled extends Error {}

export function confirmAction(actionName: string, details: string[], skipPrompt = false, jsonMode = false): void {
    if (jsonMode) {
        if (!skipPrompt) {
            throw new Error("Interactive confirmation cannot be used with --format json. Use -y / --yes to confirm.");
        }
        return;
    }

    if (skipPrompt) {
        console.log(`ℹ️  Running action: ${actionName}`);
        for (const line of details) console.log(`  ${line}`);
        return;
    }

    if (!process.stdin.isTTY) {
        throw new Error("Interactive confirmation requires a TTY. Use -y / --yes to confirm non-interactively.");
    }

    console.log(`⚠️  WARNING: DESTRUCTIVE OPERATION AHEAD`);
    console.log("===========================================");
    console.log(`🔹 Action: ${actionName}`);
    for (const line of details) console.log(line);
    console.log("===========================================");

    const answer = prompt("Are you sure you want to run this? (type 'yes' to confirm): ");
    if (answer?.trim().toLowerCase() !== "yes") {
        throw new ActionCancelled("Operation canceled safely.");
    }
}
