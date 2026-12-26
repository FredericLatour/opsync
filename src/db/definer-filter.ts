const MAX_CANDIDATE_BYTES = 4096;

function isAsciiSpace(b: number): boolean {
    return b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c || b === 0x0b;
}

function isAsciiDigit(b: number): boolean {
    return b >= 0x30 && b <= 0x39;
}

function isWordOrDollar(b: number): boolean {
    return (
        (b >= 0x30 && b <= 0x39) ||
        (b >= 0x41 && b <= 0x5a) ||
        (b >= 0x61 && b <= 0x7a) ||
        b === 0x5f ||
        b === 0x24
    );
}

function toLowerAscii(b: number): number {
    return b >= 0x41 && b <= 0x5a ? b + 0x20 : b;
}

function skipSpaces(buf: number[], p: number): number {
    while (p < buf.length && isAsciiSpace(buf[p] ?? -1)) p++;
    return p;
}

type TokenResult = { status: "need_more" } | { status: "fail" } | { status: "ok"; end: number };

function parseDefinerToken(buf: number[], start: number, stopByte: number, eof: boolean): TokenResult {
    if (start >= buf.length) return eof ? { status: "fail" } : { status: "need_more" };
    const first = buf[start] ?? -1;
    if (first === 0x60 || first === 0x27) {
        let p = start + 1;
        while (p < buf.length) {
            if (buf[p] === first) {
                p++;
                if (p < buf.length) {
                    if (buf[p] === first) {
                        p++;
                        continue;
                    }
                    return { status: "ok", end: p };
                }
                return eof ? { status: "ok", end: p } : { status: "need_more" };
            }
            p++;
        }
        return eof ? { status: "fail" } : { status: "need_more" };
    }

    let p = start;
    while (p < buf.length) {
        const b = buf[p] ?? -1;
        if (isAsciiSpace(b) || b === stopByte) break;
        // Do not consume closing `*/` of an executable comment.
        if (b === 0x2a) {
            if (p + 1 >= buf.length) return eof ? { status: "ok", end: p + 1 } : { status: "need_more" };
            if (buf[p + 1] === 0x2f) break;
        }
        p++;
    }
    if (p >= buf.length && !eof) return { status: "need_more" };
    return p > start ? { status: "ok", end: p } : { status: "fail" };
}

type ClauseResult =
    | { status: "need_more" }
    | { status: "fail" }
    | { status: "match"; end: number };

function tryParseDefinerClause(buf: number[], eof: boolean): ClauseResult {
    const keyword = "definer";
    for (let i = 0; i < Math.min(buf.length, keyword.length); i++) {
        if (toLowerAscii(buf[i] ?? -1) !== keyword.charCodeAt(i)) return { status: "fail" };
    }
    if (buf.length < keyword.length) return eof ? { status: "fail" } : { status: "need_more" };

    let p = skipSpaces(buf, keyword.length);
    if (p >= buf.length) return eof ? { status: "fail" } : { status: "need_more" };
    if (buf[p] !== 0x3d) return { status: "fail" }; // '='
    p = skipSpaces(buf, p + 1);
    if (p >= buf.length) return eof ? { status: "fail" } : { status: "need_more" };

    // Try `CURRENT_USER` / `CURRENT_USER()`
    const cu = "current_user";
    let cuPrefixMatch = true;
    for (let i = 0; i < Math.min(buf.length - p, cu.length); i++) {
        if (toLowerAscii(buf[p + i] ?? -1) !== cu.charCodeAt(i)) {
            cuPrefixMatch = false;
            break;
        }
    }
    if (cuPrefixMatch) {
        if (buf.length - p < cu.length) {
            return eof ? { status: "fail" } : { status: "need_more" };
        }
        const afterCu = p + cu.length;
        // Could still be `current_user@host` if followed by `@`
        if (afterCu >= buf.length) {
            return eof ? { status: "match", end: afterCu } : { status: "need_more" };
        }
        if (buf[afterCu] !== 0x40) {
            let q = afterCu;
            if (buf[q] === 0x28) {
                if (q + 1 >= buf.length) return eof ? { status: "fail" } : { status: "need_more" };
                if (buf[q + 1] === 0x29) q += 2;
            }
            const end = skipSpaces(buf, q);
            if (end >= buf.length && !eof) return { status: "need_more" };
            return { status: "match", end };
        }
    }

    // Parse `user@host`
    const user = parseDefinerToken(buf, p, 0x40, eof);
    if (user.status !== "ok") return user;
    if (user.end >= buf.length) return eof ? { status: "fail" } : { status: "need_more" };
    if (buf[user.end] !== 0x40) return { status: "fail" };

    const host = parseDefinerToken(buf, user.end + 1, 0x3b, eof);
    if (host.status !== "ok") return host;
    const end = skipSpaces(buf, host.end);
    if (end >= buf.length && !eof) return { status: "need_more" };
    return { status: "match", end };
}

type State =
    | "normal"
    | "quote"
    | "line_comment"
    | "dash_pending"
    | "slash_pending"
    | "plain_block_comment"
    | "block_comment_bang"
    | "maybe_definer";

/**
 * Incremental byte-level MySQL DEFINER stripper.
 * Processes arbitrary chunk boundaries without UTF-8 decoding so binary literals stay intact.
 */
export class DefinerStripper {
    private state: State = "normal";
    private inExecComment = false;
    private prevByte = -1;
    private quoteChar = 0;
    private quoteEscaped = false;
    private quoteMaybeDouble = false;
    private blockStarPending = false;
    private execStarPending = false;
    private pending: number[] = [];

    push(chunk: Uint8Array): Uint8Array {
        const out: number[] = [];
        for (let i = 0; i < chunk.length; i++) {
            this.step(chunk[i] ?? 0, out);
        }
        return out.length > 0 ? new Uint8Array(out) : new Uint8Array(0);
    }

    finish(): Uint8Array {
        const out: number[] = [];
        if (this.state === "quote" && this.quoteMaybeDouble) {
            this.quoteMaybeDouble = false;
            this.state = "normal";
        } else if (this.state === "maybe_definer") {
            const res = tryParseDefinerClause(this.pending, true);
            if (res.status === "match") {
                const tail = this.pending.slice(res.end);
                this.pending = [];
                this.state = "normal";
                this.prevByte = 0x20;
                for (const b of tail) this.step(b, out);
            } else {
                this.flushPendingRaw(out);
            }
        } else if (
            this.state === "dash_pending" ||
            this.state === "slash_pending" ||
            this.state === "block_comment_bang"
        ) {
            this.flushPendingRaw(out);
        }
        if (this.execStarPending) {
            out.push(0x2a);
            this.execStarPending = false;
        }
        return out.length > 0 ? new Uint8Array(out) : new Uint8Array(0);
    }

    private flushPendingRaw(out: number[]): void {
        for (const b of this.pending) {
            out.push(b);
            this.prevByte = b;
        }
        this.pending = [];
        this.state = "normal";
    }

    private emitByte(b: number, out: number[]): void {
        out.push(b);
        this.prevByte = b;
    }

    private readonly replay: number[] = [];

    private step(b: number, out: number[]): void {
        // A failed lookahead replays only the unconsumed bytes, without recursion.
        this.consume(b, out);
        while (this.replay.length) this.consume(this.replay.shift()!, out);
    }

    private consume(b: number, out: number[]): void {
        switch (this.state) {
            case "quote":
                return this.quoted(b, out);
            case "line_comment":
                this.emitByte(b, out);
                if (b === 0x0a) this.state = "normal";
                return;
            case "plain_block_comment":
                this.emitByte(b, out);
                if (this.blockStarPending && b === 0x2f) this.state = "normal";
                this.blockStarPending = b === 0x2a;
                return;
            case "dash_pending":
                return this.dash(b, out);
            case "slash_pending":
                if (b === 0x2a) {
                    this.pending.push(b);
                    this.state = "block_comment_bang";
                } else {
                    this.flushPendingRaw(out);
                    this.replay.unshift(b);
                }
                return;
            case "block_comment_bang":
                return this.blockHeader(b, out);
            case "maybe_definer":
                return this.clause(b, out);
            case "normal":
                return this.normal(b, out);
        }
    }

    private quoted(b: number, out: number[]): void {
        if (this.quoteMaybeDouble) {
            this.quoteMaybeDouble = false;
            if (b === this.quoteChar) this.emitByte(b, out);
            else {
                this.state = "normal";
                this.replay.unshift(b);
            }
            return;
        }
        this.emitByte(b, out);
        if (this.quoteEscaped) this.quoteEscaped = false;
        else if (b === 0x5c && this.quoteChar !== 0x60) this.quoteEscaped = true;
        else if (b === this.quoteChar) this.quoteMaybeDouble = true;
    }

    private dash(b: number, out: number[]): void {
        this.pending.push(b);
        if (this.pending.length === 2 && b === 0x2d) return;
        // A MySQL line comment requires whitespace after the second dash.
        if (this.pending.length === 3 && isAsciiSpace(b)) {
            this.flushPendingRaw(out);
            if (b !== 0x0a) this.state = "line_comment";
            return;
        }
        this.emitByte(0x2d, out);
        this.replay.unshift(...this.pending.slice(1));
        this.pending = [];
        this.state = "normal";
    }

    private blockHeader(b: number, out: number[]): void {
        this.pending.push(b);
        const length = this.pending.length;
        if (length === 3 && b === 0x21) return;
        if (length >= 4 && length < 16 && isAsciiDigit(b)) return;
        this.flushPendingRaw(out);
        if (length > 4 && isAsciiSpace(b)) {
            // Executable comments may contain SQL SECURITY and other DDL after
            // the account. Scan the body exactly as we would ordinary SQL.
            this.inExecComment = true;
            this.execStarPending = false;
        } else {
            this.state = "plain_block_comment";
            this.blockStarPending = b === 0x2a;
        }
    }

    private clause(b: number, out: number[]): void {
        this.pending.push(b);
        const result = tryParseDefinerClause(this.pending, false);
        if (result.status === "need_more" && this.pending.length < MAX_CANDIDATE_BYTES) return;
        if (result.status === "match") {
            this.prevByte = 0x20;
            this.replay.unshift(...this.pending.slice(result.end));
        } else {
            this.emitByte(this.pending[0]!, out);
            this.replay.unshift(...this.pending.slice(1));
        }
        this.pending = [];
        this.state = "normal";
    }

    private normal(b: number, out: number[]): void {
        if (this.execStarPending) {
            this.emitByte(0x2a, out);
            this.execStarPending = false;
            if (b === 0x2f) {
                this.emitByte(b, out);
                this.inExecComment = false;
                return;
            }
        }
        if (this.inExecComment && b === 0x2a) {
            this.execStarPending = true;
        } else if (b === 0x27 || b === 0x22 || b === 0x60) {
            this.emitByte(b, out);
            this.state = "quote";
            this.quoteChar = b;
            this.quoteEscaped = false;
            this.quoteMaybeDouble = false;
        } else if (b === 0x23) {
            this.emitByte(b, out);
            this.state = "line_comment";
        } else if (b === 0x2d) {
            this.pending = [b];
            this.state = "dash_pending";
        } else if (!this.inExecComment && b === 0x2f) {
            this.pending = [b];
            this.state = "slash_pending";
        } else if (toLowerAscii(b) === 0x64 && !isWordOrDollar(this.prevByte)) {
            this.pending = [b];
            this.state = "maybe_definer";
        } else {
            this.emitByte(b, out);
        }
    }
}

export function createDefinerStripTransform(): TransformStream<Uint8Array, Uint8Array> {
    const stripper = new DefinerStripper();
    return new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
            const out = stripper.push(chunk);
            if (out.byteLength > 0) controller.enqueue(out);
        },
        flush(controller) {
            const out = stripper.finish();
            if (out.byteLength > 0) controller.enqueue(out);
        },
    });
}

function concatBytes(chunks: Uint8Array[]): Uint8Array {
    let total = 0;
    for (const chunk of chunks) total += chunk.length;
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
        out.set(chunk, offset);
        offset += chunk.length;
    }
    return out;
}

/** Strip DEFINER clauses from mysqldump output safely without corrupting queries with asterisks or binary bytes. */
export function stripDefiners(sql: string): string;
export function stripDefiners(sql: Uint8Array): Uint8Array;
export function stripDefiners(sql: string | Uint8Array): string | Uint8Array {
    if (typeof sql === "string") {
        const encoded = new TextEncoder().encode(sql);
        const cleaned = stripDefiners(encoded);
        return new TextDecoder().decode(cleaned);
    }
    const stripper = new DefinerStripper();
    const head = stripper.push(sql);
    const tail = stripper.finish();
    return tail.byteLength === 0 ? head : concatBytes([head, tail]);
}
