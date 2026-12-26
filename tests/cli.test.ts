import { randomBytes } from "node:crypto";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";

const entry = join(import.meta.dir, "../src/cli.ts");

async function cli(args: string[], files: Record<string, string | Uint8Array> = {}, docker?: string) {
    const dir = await mkdtemp(join(tmpdir(), "opsync-cli-"));
    try {
        for (const [name, data] of Object.entries(files)) {
            const fullPath = join(dir, name);
            await mkdir(join(fullPath, ".."), { recursive: true });
            await Bun.write(fullPath, data);
        }
        const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir };
        if (docker) {
            await writeFile(join(dir, "docker"), `#!/bin/sh\nset -eu\n${docker}`, { mode: 0o755 });
            env.PATH = `${dir}:${env.PATH}`;
        }
        const p = Bun.spawn([process.execPath, entry, ...args], {
            cwd: dir,
            timeout: 3500,
            env,
            stdout: "pipe",
            stderr: "pipe",
            stdin: "ignore",
        });
        const [out, err, code] = await Promise.all([
            new Response(p.stdout).text(),
            new Response(p.stderr).text(),
            p.exited,
        ]);
        return { out, err, code };
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

describe("CLI container targeting", () => {
    const source = "1".repeat(64);
    const target = "2".repeat(64);
    const n8n = "3".repeat(64);
    const docker = `
case "$1" in
    ps) printf '%s\\t%s\\n' ${source} db-src.1.abc ${target} db-dst.1.def ${n8n} n8n.1.xyz ;;
    exec)
        if [ "$3" = "${n8n}" ]; then echo '[]'
        elif [ "$5" = "${source}" ] && [ "$6" = mysqldump ]; then echo 'SELECT 1;'
        elif [ "$5" = "${target}" ] && [ "$6" = mysql ]; then grep -Fq 'SELECT 1;'
        else echo "unexpected docker exec arguments" >&2; exit 1; fi ;;
    *) exit 1 ;;
esac`;

    it("resolves both DB profiles and applies endpoint, shared, and profile selectors in order", async () => {
        const profile = 'host="localhost"\nport=3306\nuser="test"\npassword=""\ndatabase="app"';
        const files = { ".opsync.toml": `[db.src]\n${profile}\ncontainer="db-src.*"\n[db.dst]\n${profile}\ncontainer="db-dst.*"\n` };
        const args = ["db", "dump-import", "src", "dst", "table1", "--yes"];
        for (const flags of [
            [],
            ["--container", "*-src.*", "--target-container", "*-dst.*"],
            ["--container", "*-dst.*", "--source-container", "*-src.*"],
            ["--source-container", source.slice(0, 8)],
        ]) {
            const result = await cli([...args, ...flags], files, docker);
            expect(result.code, result.err).toBe(0);
            expect(result.out).toContain("Source client: db-src.1.abc");
            expect(result.out).toContain("Target client: db-dst.1.def");
        }
        const ambiguous = await cli([...args, "--target-container", "db-*"], files, docker);
        expect(ambiguous.code).toBe(1);
        expect(ambiguous.err).toContain("db-dst.1.def, db-src.1.abc");
    });

    it("backs up the selected n8n container from TOML or an overriding CLI pattern", async () => {
        const args = ["n8n", "backup-folder", "--dir", "./out", "--format", "json"];
        for (const [configured, flags] of [["n8n.*", []], ["missing", ["--container", "n8n.*"]]] as const) {
            const result = await cli([...args, ...flags], { ".opsync.toml": `[backup_n8n]\ncontainer="${configured}"` }, docker);
            expect(result.code, result.out + result.err).toBe(0);
            expect(JSON.parse(result.out).container).toBe("n8n.1.xyz");
        }
    });

    it("requires an explicit n8n target even when a single n8n container is running", async () => {
        const files = { ".opsync.toml": "[backup_n8n]\n" };
        const backup = await cli(["n8n", "backup-folder", "--dir", "./out", "--format", "json"], files, docker);
        expect(backup.code).toBe(1);
        expect(JSON.parse(backup.out).error).toContain("--container or [backup_n8n].container");
        const restore = await cli(["n8n", "restore-folder", "--dir", "./out", "--latest", "--yes"], files, docker);
        expect(restore.code).toBe(1);
        expect(restore.err).toContain("--container or [backup_n8n].container");
    });
});

describe("CLI startup", () => {
    it("shows version and nested help without reading a configuration", async () => {
        expect(await cli(["--version"])).toEqual({ out: `${version}\n`, err: "", code: 0 });
        const result = await cli(["db", "dump-import", "--help"]);
        expect(result.code).toBe(0);
        expect(result.out).toContain("--source-container");

        const n8nFolderHelp = await cli(["n8n", "backup-folder", "--help"]);
        expect(n8nFolderHelp.code).toBe(0);
        expect(n8nFolderHelp.out).toContain("--dir");

        const n8nRestoreFolderHelp = await cli(["n8n", "restore-folder", "--help"]);
        expect(n8nRestoreFolderHelp.code).toBe(0);
        expect(n8nRestoreFolderHelp.out).toContain("--dir");
    });

    it("reports missing explicit configuration cleanly", async () => {
        const result = await cli(["--config", "missing.toml", "db", "backup-folder", "test"]);
        expect(result.code).toBe(1);
        expect(result.err).toContain("Configuration not found");
    });

    it("keeps malformed secret values out of parse diagnostics", async () => {
        const result = await cli(["--config", "broken.toml", "db", "backup-folder", "test"], {
            "broken.toml": 'password = "private-fixture-value',
        });
        expect(result.code).toBe(1);
        expect(result.err).not.toContain("private-fixture-value");
    });

    it("accepts n8n-only configuration and validates restore scopes", async () => {
        const result = await cli(["--config", "n8n.toml", "n8n", "restore-s3", "--only", "typo"], {
            "n8n.toml": "[backup_n8n]\n",
        });
        expect(result.code).toBe(1);
        expect(result.err).toContain("Allowed choices");
    });

    it("validates n8n restore-s3 flags before resolving Docker containers", async () => {
        const result = await cli(["--config", "n8n.toml", "n8n", "restore-s3"], {
            "n8n.toml": `[s3.prod]
accessKeyId = "k"
secretAccessKey = "s"
endpoint = "https://s3.example.com"
region = "us-east-1"
bucket = "b"

[backup_n8n]
s3 = "prod"
`,
        });
        expect(result.code).toBe(1);
        expect(result.out).toBe("");
        expect(result.err).toContain("--latest, --file <key>, or --list");
    });

    it("supports n8n restore-folder --list in json and text formats", async () => {
        const result = await cli(
            ["--config", "n8n.toml", "n8n", "restore-folder", "--dir", "./backups", "--list", "--format=json"],
            {
                "n8n.toml": "[backup_n8n]\n",
                "backups/daily/n8n_2026_10_01_00_00_00.tar.gz": "fixture",
                "backups/daily/n8n_staging_2026_10_02_00_00_00.tar.gz": "fixture",
            },
        );
        expect(result.code).toBe(0);
        const listed = JSON.parse(result.out);
        expect(listed).toEqual([
            {
                key: "daily/n8n_2026_10_01_00_00_00.tar.gz",
                folder: "daily",
                filename: "n8n_2026_10_01_00_00_00.tar.gz",
                isGzip: true,
            },
        ]);
    });

    it("keeps --format=json stdout parseable and isolates sibling prefixes", async () => {
        const result = await cli(
            ["--config", "test.toml", "db", "restore-folder", "test", "--dir", "./backups", "--list", "--format=json"],
            {
                "test.toml": '[db.test]\nhost="localhost"\nport=3306\nuser="test"\npassword=""\ndatabase="app"\n',
                "backups/daily/app_2026_10_01_00_00_00.sql.gz": "fixture",
                "backups/daily/app_staging_2026_10_02_00_00_00.sql.gz": "fixture",
            },
        );
        expect(result.code).toBe(0);
        expect(JSON.parse(result.out)).toEqual([
            {
                key: "daily/app_2026_10_01_00_00_00.sql.gz",
                folder: "daily",
                filename: "app_2026_10_01_00_00_00.sql.gz",
                isGzip: true,
            },
        ]);
    });

    it("exits nonzero when non-interactive confirmation is missing --yes", async () => {
        const result = await cli(
            ["--config", "test.toml", "db", "restore-folder", "test", "--file", "./sample.sql"],
            {
                "test.toml": '[db.test]\nhost="localhost"\nport=3306\nuser="test"\npassword=""\ndatabase="app"\n',
                "sample.sql": "SELECT 1;\n",
            },
        );
        expect(result.code).toBe(1);
        expect(result.err).toContain("--yes");
    });

    it("writes missing-flag usage errors to stderr, keeping stdout empty", async () => {
        const result = await cli(
            ["--config", "test.toml", "db", "restore-folder", "test", "--dir", "./empty", "--format=json"],
            {
                "test.toml": '[db.test]\nhost="localhost"\nport=3306\nuser="test"\npassword=""\ndatabase="app"\n',
            },
        );
        expect(result.code).toBe(1);
        expect(result.out).toBe("");
        expect(result.err).toContain("--latest");
    });
});

describe("backup and restore safeguards", () => {
    const config = `[db.test]
host="localhost"
user="test"
port=3306
database="app"
password=""
container="stub"
[backup_folder]
dir="backups"
ignore_tables=["other"]
[backup_n8n]
dir="backups"
container="stub"
[rolling]
keep_last=1`;
    const files = { ".opsync.toml": config };
    const docker = `
if [ "$1" = ps ]; then printf 'abcdef123456\\tstub\\n'; exit; fi
case "$*" in
    *mysqldump*) echo 'SELECT 1;' ;;
    *mysql*) cat >/dev/null ;;
    *import:workflow*) cat >/dev/null; echo 'workflow error' >&2; exit 1 ;;
    *) cat >/dev/null ;;
esac`;
    const restore = ["db", "restore-folder", "test", "--yes", "--format=json"];

    it("uses the filtered table list in filenames and refuses empty selections", async () => {
        const args = ["db", "backup-folder", "test", "--format=json", "--tables"];
        const selected = await cli([...args, "items,other,logs", "--ignore-table", "logs"], files, docker);
        expect(selected.code, selected.err).toBe(0);
        expect(JSON.parse(selected.out).outputFile).toMatch(/^backups\/items_\d{4}_.+_[a-f0-9]{32}\.sql\.gz$/);
        for (const empty of ["", " , ", "other"]) {
            const result = await cli([...args, empty], files, docker);
            expect(result.code).toBe(1);
            expect(result.err + result.out).toMatch(/table/i);
        }
    });

    it("selects keys inside the configured directory and honors explicit direct paths", async () => {
        const inputs = { ...files, "same.sql": "SELECT 'cwd';", "backups/same.sql": "SELECT 'backup';" };
        for (const [file, expected] of [["same.sql", "backup"], ["./same.sql", "cwd"]] as const) {
            const result = await cli([...restore, "--dir", "backups", "--file", file], inputs,
                docker.replace("*mysql*) cat >/dev/null", `*mysql*) grep -q "SELECT '${expected}'"`));
            expect(result.code, result.err + result.out).toBe(0);
            expect(JSON.parse(result.out).source).toContain(file.startsWith("./") ? "folder `.`" : "folder `backups`");
        }
    });

    for (const args of [["db", "restore-folder", "test"], ["n8n", "restore-folder"]]) {
        it(`permits an empty prefix only for listing or explicit files in ${args[0]}`, async () => {
            const ext = args[0] === "db" ? "sql" : "tar.gz";
            const inputs = { ...files, [`backups/zoo_2023_08_01.${ext}`]: "old", [`backups/aaa_2026_12_24.${ext}`]: "new" };
            const list = await cli([...args, "--file-prefix", "", "--list", "--format=json"], inputs);
            expect(JSON.parse(list.out)).toHaveLength(2);
            const latest = await cli([...args, "--file-prefix", "", "--latest", "-y"], inputs, docker);
            expect(latest.code).toBe(1);
            expect(latest.err).toContain("--file-prefix");
        });
    }

    it("reports actual local output and deletions if monthly publication fails", async () => {
        const month = new Date().toISOString().slice(0, 7).replace("-", "_");
        const old = "backups/daily/app_2000_01_01_00_00_00.sql";
        const result = await cli(["db", "backup-folder", "test", "--format=json", "--rolling"],
            { ...files, [old]: "old", [`backups/monthly/app_${month}.sql.gz/child`]: "block rename" }, docker);
        expect(result.code).toBe(1);
        const report = JSON.parse(result.out);
        expect(report.deletedDaily).toEqual([old]);
        expect(report.outputFile).toMatch(/^backups\/daily\/app_/);
        expect(report.monthlyCreated).toBeUndefined();
    });

    it("never starts the importer for an empty local file", async () => {
        const result = await cli([...restore, "--file", "empty.sql"], { ...files, "backups/empty.sql": "" },
            docker.replace("*mysql*) cat >/dev/null", "*mysql*) echo started >&2; exit 5"));
        expect(result.code).toBe(1);
        expect(result.err + result.out).toMatch(/empty (SQL|backup)|is empty/i);
        expect(result.err + result.out).not.toContain("started");
    });

    for (const fault of ["header", "body", "trailer"]) {
        it(`returns a single JSON error for a damaged gzip ${fault}`, async () => {
            let bytes = Bun.gzipSync(randomBytes(256 * 1024));
            if (fault === "header") bytes[3] = 0xff;
            if (fault === "body") bytes[100000] = (bytes[100000] ?? 0) ^ 1;
            if (fault === "trailer") bytes = bytes.slice(0, -6);
            const result = await cli([...restore, "--file", "bad.sql.gz"], { ...files, "backups/bad.sql.gz": bytes }, docker);
            expect(result.code, result.err).toBe(1);
            expect(JSON.parse(result.out).status).toBe("error");
            expect(result.err).toBe("");
        });
    }
});

describe("n8n restore validation", () => {
    const config = '[backup_n8n]\ncontainer="stub"\ndir="backups"\ntmp_dir="tmp"';
    const docker = `
if [ "$1" = ps ]; then printf 'abcdef123456\\tstub\\n'; exit; fi
cat >/dev/null
case "$*" in *import:workflow*) echo 'native failure' >&2; exit 1 ;; esac`;
    const manifest = { service: "n8n", version: "1.0", workflowsCount: 0, credentialsCount: 0 };
    const args = ["n8n", "restore-folder", "--dir", "backups", "--file", "sample.tar", "-y", "--format=json"];

    async function archive(workflows: unknown[], credentials: unknown[], metadata?: string) {
        const dir = await mkdtemp(join(tmpdir(), "opsync-archive-"));
        try {
            await Bun.write(join(dir, "workflows.json"), JSON.stringify(workflows));
            await Bun.write(join(dir, "credentials.json"), JSON.stringify(credentials));
            const names = ["workflows.json", "credentials.json"];
            if (metadata !== undefined) {
                await Bun.write(join(dir, "manifest.json"), metadata);
                names.push("manifest.json");
            }
            const result = Bun.spawnSync(["tar", "-cf", "-", "-C", dir, ...names]);
            expect(result.exitCode).toBe(0);
            return { ".opsync.toml": config, "backups/sample.tar": result.stdout };
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    }

    it("uses the archive in --dir even if the working directory contains a different file", async () => {
        const inputs = await archive([], []);
        const result = await cli(args, { ...inputs, "sample.tar": "invalid" }, docker);
        expect(result.code, result.err + result.out).toBe(0);
        expect(JSON.parse(result.out).source).toContain("backups");
    });

    it("checks a present manifest and counts for the selected scope only", async () => {
        for (const metadata of ["{", JSON.stringify({ ...manifest, version: "unknown" }), JSON.stringify({ ...manifest, workflowsCount: 1 })]) {
            const result = await cli(args, await archive([], [], metadata), docker);
            expect(result.code).toBe(1);
            expect(JSON.parse(result.out).error).toMatch(/manifest/i);
        }
        const scoped = await cli([...args, "--only", "credentials"], await archive([{}], [], JSON.stringify(manifest)), docker);
        expect(scoped.code, scoped.err + scoped.out).toBe(0);
        expect(JSON.parse(scoped.out).credentialsCount).toBe(0);
    });

    it("rejects malformed credentials without logging their contents", async () => {
        const result = await cli(args, await archive([], [{ data: "fixture-private" }]), docker);
        expect(result.code).toBe(1);
        expect(JSON.parse(result.out).error).toMatch(/credential/i);
        expect(result.err + result.out).not.toContain("fixture-private");
    });

    it("reports an already completed credential import when workflow import fails", async () => {
        const inputs = await archive([{ name: "test", nodes: [], connections: {} }], [{ name: "test", type: "httpBasicAuth", data: {} }]);
        const result = await cli(args, inputs, docker);
        expect(result.code).toBe(1);
        const report = JSON.parse(result.out);
        expect(report.credentialsCount).toBe(1);
        expect(report.error).toContain("native failure");
        expect(report.error).toMatch(/credentials.*imported/i);
    });
});

it("rejects an empty db import before starting a client", async () => {
    const result = await cli(["db", "import", "test", "./empty.sql", "--yes"], {
        ".opsync.toml": '[db.test]\nuser="test"\nhost="localhost"\nport=3306\ndatabase="app"\npassword=""\ncontainer="stub"',
        "empty.sql": "",
    }, "echo 'unexpected docker invocation' >&2; exit 1");
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/is empty/);
    expect(result.err).not.toContain("unexpected docker invocation");
});

it("reports the exact n8n archive selected by --latest before importing", async () => {
    const result = await cli(["n8n", "restore-folder", "--latest", "-y"], {
        ".opsync.toml": '[backup_n8n]\ncontainer="stub"\ndir="backups"\ntmp_dir="tmp"',
        "backups/daily/n8n_2026_12_24_00_00_00_00000000.tar": "bad",
        "backups/n8n_2026_12_25_00_00_00_00000000.tar": "bad",
    }, "printf 'abcdef123456\\tstub\\n'");
    expect(result.code).toBe(1);
    expect(result.out).toContain("n8n_2026_12_25_00_00_00_00000000.tar");
    expect(result.out).not.toContain("n8n_2026_12_24");
});
