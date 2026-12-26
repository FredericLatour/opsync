import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DbConfigSchema } from "../src/config";
import { buildRestoreCommand, runDatabaseCommand, transferDatabase } from "../src/db/client";
import { dumpDatabase } from "../src/db/dumper";
import { executeRestore, prepareRestoreSql, prepareRestoreSqlStream } from "../src/db/restorer";

const container = process.env.OPSYNC_MYSQL_TEST_CONTAINER;
const tag = `opsync_test_${crypto.randomUUID().replaceAll("-", "")}`;
const profile = (database: string) => DbConfigSchema.parse({ host: "127.0.0.1", port: 3306, user: "root", password: "opsync-fixture-only", database, container });
const source = profile(`${tag}_src`);
const target = profile(`${tag}_dst`);
let dir: string;
async function query(db: typeof source, sql: string) {
    const plan = buildRestoreCommand(db);
    plan.argv.push("-N", "-B");
    return new TextDecoder().decode(await runDatabaseCommand(plan, new TextEncoder().encode(sql))).trim();
}

describe.skipIf(!container)("MySQL native round trips (isolated fixture container)", () => {
    beforeAll(async () => {
        dir = await mkdtemp(join(tmpdir(), "opsync-mysql-"));
        await query(profile("mysql"), `CREATE DATABASE ${source.database}; CREATE DATABASE ${target.database};`);
        await query(source, [
            "CREATE TABLE items (id int PRIMARY KEY AUTO_INCREMENT, value text);",
            "INSERT INTO items(value) VALUES ('literal DEFINER=alice@localhost'), ('second');",
            "CREATE VIEW counts AS SELECT count(*) AS total FROM items;",
            "CREATE SQL SECURITY INVOKER VIEW caller_counts AS SELECT count(*) AS total FROM items;",
            "CREATE PROCEDURE item_count() SELECT COUNT(*) FROM items;",
            "CREATE TRIGGER mark_item BEFORE INSERT ON items FOR EACH ROW SET NEW.value = CONCAT('src:', NEW.value);",
            "CREATE TABLE binary_keys (query_hash BINARY(8) PRIMARY KEY, payload BLOB);",
            "INSERT INTO binary_keys(query_hash, payload) VALUES (X'80FFFEC328EDA080', X'DEADBEEF00FF8081'), (X'91FEFFE228A18182', X'CAFEBABE00FE9091');",
        ].join(" "));
    });
    afterAll(async () => {
        await query(profile("mysql"), `DROP DATABASE IF EXISTS ${source.database}; DROP DATABASE IF EXISTS ${target.database};`);
        if (dir) await rm(dir, { recursive: true, force: true });
    });
    it("restores gzip dumps, views, binary primary keys, and literal DEFINER row values", async () => {
        const dump = await dumpDatabase({ db: source, mode: "full", gzip: true, localDir: dir, prefix: "fixture_" });
        await executeRestore({ targetDb: target, sqlData: prepareRestoreSql(await Bun.file(dump.finalPath).bytes()) });
        expect(await query(target, "SELECT value FROM items WHERE id=1")).toBe("literal DEFINER=alice@localhost");
        expect(await query(target, "SELECT total FROM counts")).toBe("2");
        expect(await query(target, "SELECT HEX(query_hash), HEX(payload) FROM binary_keys ORDER BY query_hash")).toBe(
            "80FFFEC328EDA080\tDEADBEEF00FF8081\n91FEFFE228A18182\tCAFEBABE00FE9091"
        );
    });
    it("preserves both view security modes and database routines", async () => {
        const dump = await dumpDatabase({ db: source, mode: "full", localDir: dir, prefix: "views_" });
        await executeRestore({ targetDb: target, sqlStream: prepareRestoreSqlStream(Bun.file(dump.finalPath).stream()) });
        expect(await query(target, "SELECT SECURITY_TYPE FROM information_schema.views WHERE TABLE_SCHEMA=DATABASE() ORDER BY TABLE_NAME")).toBe("INVOKER\nDEFINER");
        expect(await query(target, "CALL item_count()")).toBe("2");
    });

    it("keeps routines and triggers in whole-database schema backups without business rows", async () => {
        const dump = await dumpDatabase({ db: source, mode: "schema", localDir: dir, prefix: "schema_" });
        await executeRestore({ targetDb: target, sqlStream: prepareRestoreSqlStream(Bun.file(dump.finalPath).stream()) });
        expect(await query(target, "CALL item_count()")).toBe("0");
        expect(await query(target, "INSERT INTO items(value) VALUES ('check'); SELECT value FROM items")).toBe("src:check");
    });

    it("keeps excluded tables and database-wide routines out of selected backups", async () => {
        const dump = await dumpDatabase({
            db: source, mode: "full", tables: ["items", "binary_keys"], ignoreTables: ["binary_keys"],
            localDir: dir, prefix: "selected_",
        });
        const sql = await Bun.file(dump.finalPath).text();
        expect(sql).not.toContain("binary_keys");
        expect(sql).not.toContain("item_count");
        expect(sql).toContain("mark_item");
    });

    it("adds rows without replacing destination triggers or procedures in data mode", async () => {
        await query(target, [
            "DROP TABLE IF EXISTS items; DROP TABLE IF EXISTS binary_keys;",
            "CREATE TABLE items (id int PRIMARY KEY, value text);",
            "CREATE TABLE binary_keys (query_hash BINARY(8) PRIMARY KEY, payload BLOB);",
            "CREATE TRIGGER mark_item BEFORE INSERT ON items FOR EACH ROW SET NEW.value = CONCAT('dst:', NEW.value);",
            "DROP PROCEDURE IF EXISTS item_count; CREATE PROCEDURE item_count() SELECT 9;",
        ].join(" "));
        const dump = await dumpDatabase({ db: source, mode: "data", localDir: dir, prefix: "data_" });
        const sql = await Bun.file(dump.finalPath).text();
        expect(sql).not.toMatch(/TRIGGER |PROCEDURE |CREATE TABLE /);
        await executeRestore({ targetDb: target, sqlStream: prepareRestoreSqlStream(Bun.file(dump.finalPath).stream()) });
        expect(await query(target, "SELECT value FROM items WHERE id=2")).toBe("dst:second");
        expect(await query(target, "CALL item_count()")).toBe("9");
    });

    it("transfers the full selected table and trigger while preserving unrelated routines", async () => {
        await query(target, "DROP TABLE IF EXISTS items; CREATE TABLE items (old_column int); DROP PROCEDURE IF EXISTS item_count; CREATE PROCEDURE item_count() SELECT 9;");
        await transferDatabase(source, target, ["items"]);
        expect(await query(target, "SELECT count(*) FROM items")).toBe("2");
        expect(await query(target, "INSERT INTO items(value) VALUES ('new'); SELECT value FROM items WHERE id=3")).toBe("src:new");
        expect(await query(target, "CALL item_count()")).toBe("9");
    });
});
