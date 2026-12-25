// `bun:sqlite` for the Node build of the adapter, on `node:sqlite`: the part that the bundled opencodex uses.
import {DatabaseSync, type SQLInputValue} from "node:sqlite";
import {pathToFileURL} from "node:url";

export const constants = {
    SQLITE_OPEN_READONLY: 0x1,
    SQLITE_OPEN_READWRITE: 0x2,
    SQLITE_OPEN_CREATE: 0x4,
    SQLITE_OPEN_URI: 0x40,
};

/** The primary result codes that opencodex tells apart, by the name `bun:sqlite` puts in `error.code`. */
const RESULT_CODES: Record<number, string> = {
    5: "SQLITE_BUSY",
    6: "SQLITE_LOCKED",
    8: "SQLITE_READONLY",
    10: "SQLITE_IOERR",
    11: "SQLITE_CORRUPT",
    13: "SQLITE_FULL",
    14: "SQLITE_CANTOPEN",
    19: "SQLITE_CONSTRAINT",
    26: "SQLITE_NOTADB",
};

/** Runs `step`, and gives a SQLite failure the `code` of `bun:sqlite` in place of Node's `ERR_SQLITE_ERROR`. */
function named<T>(step: () => T): T {
    try {
        return step();
    } catch (error) {
        if (error instanceof Error && "errcode" in error && typeof error.errcode === "number") {
            const name = RESULT_CODES[error.errcode & 0xff];
            if (name !== undefined) Object.assign(error, {code: name});
        }
        throw error;
    }
}

interface OpenOptions {
    create?: boolean;
    readwrite?: boolean;
    readonly?: boolean;
}

function location(path: string, options: OpenOptions | undefined): string {
    if (options === undefined || options.create === true) return path;
    if (path === ":memory:" || path === "") return path;
    // `node:sqlite` always opens with SQLITE_OPEN_CREATE; only a URI can ask for an existing file.
    return `${pathToFileURL(path).href}?mode=${options.readonly === true ? "ro" : "rw"}`;
}

export class Database {
    private readonly database: DatabaseSync;

    constructor(path: string, options?: OpenOptions) {
        this.database = named(() => new DatabaseSync(location(path, options)));
    }

    exec(sql: string): void {
        named(() => this.database.exec(sql));
    }

    query(sql: string) {
        const statement = named(() => this.database.prepare(sql));
        return {
            get: (...parameters: SQLInputValue[]) => named(() => statement.get(...parameters)) ?? null,
            all: (...parameters: SQLInputValue[]) => named(() => statement.all(...parameters)),
            run: (...parameters: SQLInputValue[]) => named(() => statement.run(...parameters)),
        };
    }

    close(): void {
        this.database.close();
    }
}
