export interface DockerOptions {
    container: string;
    user?: string;
}

/** No TTY: exports must remain byte-for-byte streams, including in cron. */
export function dockerExecArgs(opts: DockerOptions, args: string[]): string[] {
    return ["docker", "exec", "-i", ...(opts.user ? ["--user", opts.user] : []), opts.container, ...args];
}

export async function runDocker(args: string[], input?: string): Promise<string> {
    let proc: Bun.Subprocess<"ignore" | Uint8Array, "pipe", "pipe">;
    try {
        proc = Bun.spawn(args, {
            stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
            stdout: "pipe",
            stderr: "pipe",
        });
    } catch {
        throw new Error("Cannot start Docker. Check that the Docker CLI is installed and on PATH.");
    }
    const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
    ]);
    if (code !== 0) throw new Error(`Docker command failed (${code}): ${stderr.trim()}`);
    return stdout;
}

export interface ContainerInfo {
    id: string;
    name: string;
}

interface ContainerMatchOptions {
    allowShortIdPrefixes?: boolean;
}

export function selectContainer(
    containers: ContainerInfo[],
    selector: string,
    options: ContainerMatchOptions = {},
): ContainerInfo {
    const pattern = selector.includes("*")
        ? new RegExp(`^${selector.split(/\*+/).map(RegExp.escape).join(".*")}$`)
        : undefined;
    let matches = containers.filter(({ id, name }) => {
        if (pattern) return pattern.test(name);
        return name === selector || id === selector || (selector.length >= 12 && id.startsWith(selector));
    });
    // DB clients previously used docker exec directly, which checks names before short ID prefixes.
    if (!matches.length && options.allowShortIdPrefixes && /^[a-f0-9]{1,11}$/.test(selector)) {
        matches = containers.filter(({ id }) => id.startsWith(selector));
    }
    const first = matches[0];
    if (!first) {
        throw new Error(`No running container matches '${selector}'. Check the name or ID with docker ps.`);
    }
    if (matches.length > 1) {
        const names = matches.map((c) => c.name).sort().join(", ");
        throw new Error(`Multiple running containers match '${selector}': ${names}. Use a more specific selector.`);
    }
    return first;
}

/** Reuse a confirmed selection so later execs address the same container ID. */
export async function resolveContainer(
    selector: string | ContainerInfo,
    options?: ContainerMatchOptions,
): Promise<ContainerInfo> {
    if (typeof selector !== "string") return selector;
    const output = await runDocker(["docker", "ps", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"]);
    const containers = output
        .trimEnd()
        .split("\n")
        .filter(Boolean)
        .map((line) => {
            const [id = "", name = ""] = line.split("\t");
            return { id, name };
        });
    return selectContainer(containers, selector, options);
}

/** Isolated files avoid interleaving simultaneous exports/imports and are removed on failure. */
export function n8nExportScript(kind: "workflow" | "credentials", decrypted = false): string {
    return `set -eu
umask 077
work=$(mktemp -d /tmp/opsync-export.XXXXXX)
trap 'rm -rf "$work"' EXIT HUP INT TERM
if n8n export:${kind} --all${decrypted ? " --decrypted" : ""} --output="$work/data.json" > "$work/log" 2>&1; then
  cat "$work/log" >&2
  cat "$work/data.json"
else
  status=$?
  cat "$work/log" >&2
  if [ "$status" -eq 1 ] && grep -Fxq 'No ${kind === "workflow" ? "workflows" : "credentials"} found with specified filters' "$work/log"; then
    printf '[]'
  else
    exit "$status"
  fi
fi`;
}

export function n8nImportScript(kind: "workflow" | "credentials"): string {
    return `set -eu
umask 077
work=$(mktemp -d /tmp/opsync-import.XXXXXX)
trap 'rm -rf "$work"' EXIT HUP INT TERM
cat > "$work/data.json"
n8n import:${kind} --input="$work/data.json"`;
}
