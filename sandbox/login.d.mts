// What src/ and the tests use of login.mjs, which isn't compiled.
export type LoginKind = 'claude' | 'codex';

export function prepare(host: string, box: string, name: LoginKind): void;
export function keepLogin(host: string, box: string, name: LoginKind): () => void;

/** What keeps two copies of a login the same. */
export class Bridge {
    constructor(host: string, box: string, name: LoginKind);
    copy(): boolean;
    sync(): void;
    repair(options?: { now?: boolean }): void;
    repairBeside(path: string): void;
}
