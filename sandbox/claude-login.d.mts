// What src/ and the tests use of claude-login.mjs, which isn't compiled.
export function prepare(host: string, box: string): void;
export function keepLogin(host: string, box: string): () => void;

/** What keeps two copies of a login the same. */
export class Bridge {
    constructor(host: string, box: string);
    copy(): boolean;
    sync(): void;
    repair(options?: { now?: boolean }): void;
    repairBeside(path: string): void;
}
