import { describe, expect, it } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { dockerExecArgs, n8nExportScript, n8nImportScript, selectContainer } from "../src/docker";

const swarm = { id: "a".repeat(64), name: "n8n.1.abc" };
const compose = { id: "b".repeat(64), name: "other-n8n-1" };
const containers = [swarm, compose];

describe("Docker compatibility", () => {
    it("selects exact names, full IDs and ID prefixes of at least 12 characters", () => {
        expect(selectContainer(containers, compose.name)).toEqual(compose);
        expect(selectContainer(containers, swarm.id)).toEqual(swarm);
        expect(selectContainer(containers, swarm.id.slice(0, 12))).toEqual(swarm);
        for (const selector of ["n8n", swarm.id.slice(0, 11)]) {
            expect(() => selectContainer(containers, selector)).toThrow(`No running container matches '${selector}'`);
        }
    });
    it("preserves Docker's shorter DB ID prefixes and exact short names", () => {
        const options = { allowShortIdPrefixes: true };
        expect(selectContainer(containers, "aaaa", options)).toEqual(swarm);
        const named = { ...compose, name: "aaaa" };
        expect(selectContainer([swarm, named], "aaaa", options)).toEqual(named);
        const replica = { id: `aaaa${compose.id.slice(4)}`, name: "replica" };
        expect(() => selectContainer([swarm, replica], "aaaa", options)).toThrow("n8n.1.abc, replica");
    });
    it("matches * only against whole container names, treating the other characters literally", () => {
        expect(selectContainer(containers, "n8n.*")).toEqual(swarm);
        expect(selectContainer(containers, "*-n8n-*")).toEqual(compose);
        expect(selectContainer(containers, "n8n*.1.abc")).toEqual(swarm);
        for (const [selector, name] of [
            ["n8n.*", "n8nx1.abc"],
            ["n8n.*", "prefix-n8n.1.abc"],
            ["n8n*abc", "n8n.1.abc-extra"],
            ["n8n[.]1*", swarm.name],
            ["n8n.?*", "n8n.1"],
            ["a*", swarm.name], // Only the ID begins with "a".
        ] as const) {
            expect(() => selectContainer([{ id: swarm.id, name }], selector)).toThrow("No running container");
        }
        expect(() => selectContainer([], "*")).toThrow("No running container");
    });
    it("lists every matching name for ambiguous globs and ID prefixes", () => {
        expect(() => selectContainer(containers, "*n8n*")).toThrow("n8n.1.abc, other-n8n-1");
        const samePrefix = { id: `${swarm.id.slice(0, 12)}${compose.id.slice(12)}`, name: "replica" };
        expect(() => selectContainer([swarm, samePrefix], swarm.id.slice(0, 12))).toThrow("n8n.1.abc, replica");
    });
    it("uses the configured container user by default and accepts numeric user/group overrides", () => {
        expect(dockerExecArgs({ container: "test" }, ["n8n"])).toEqual(["docker", "exec", "-i", "test", "n8n"]);
        expect(dockerExecArgs({ container: "test", user: "1234:1234" }, ["n8n"])).toContain("1234:1234");
    });
    it("separates export logs from JSON and removes temporary files even on failure", async () => {
        const dir = await mkdtemp(join(tmpdir(), "opsync-shell-test-"));
        try {
            await Bun.write(join(dir, "n8n"), `#!/bin/sh\nfor arg do case "$arg" in --output=*|--input=*) file="\${arg#*=}";; esac; done\nprintf '%s' "$file" > "$RECORD"\necho '[startup] {notice}'\nif [ "$FAIL" = 1 ]; then exit 7; fi\ncase "$1" in export:*) printf '[{"id":"fixture"}]' > "$file";; esac\n`, { mode: 0o755 });
            await chmod(join(dir, "n8n"), 0o755);
            async function run(script: string, fail = false) {
                const p = Bun.spawn(["sh", "-c", script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RECORD: join(dir, "path"), FAIL: fail ? "1" : "0" }, stdin: new TextEncoder().encode("[]"), stdout: "pipe", stderr: "pipe" });
                const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
                if (!(await Bun.file(join(dir, "path")).exists())) throw new Error(err);
                const file = await Bun.file(join(dir, "path")).text();
                expect(await Bun.file(file).exists()).toBe(false);
                return { out, code };
            }
            expect(await run(n8nExportScript("workflow"))).toEqual({ out: '[{"id":"fixture"}]', code: 0 });
            expect((await run(n8nExportScript("credentials"), true)).code).toBe(7);
            expect((await run(n8nImportScript("credentials"), true)).code).toBe(7);
        } finally { await rm(dir, { recursive: true, force: true }); }
    });
});
