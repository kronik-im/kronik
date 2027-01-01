import { writeSync } from 'node:fs';

/** Log a line of the relay's or a hook's. Not console.log: on a full disk, that fails in an event nobody handles, which would end the relay. */
export const log = (msg: string): void => {
    try {
        writeSync(1, `${new Date().toISOString()} ${msg}\n`);
    } catch {
        // Nowhere left to say it.
    }
};
