import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { version } from "../package.json";

const entry = join(import.meta.dir, "../src/cli.ts");

async function cli(args: string[], files: Record<string, string> = {}, docker?: string) {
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
