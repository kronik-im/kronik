// Questions to the user, in the terminal.

import { createInterface } from 'node:readline';

/** Show the user a text and put a yes or no question to them. No answer is a no. */
export function ask(
    text: string,
    question: string,
    { input = process.stdin, output = process.stdout }: { input?: NodeJS.ReadableStream; output?: NodeJS.WritableStream } = {},
): Promise<boolean> {
    output.write(`${text}\n`);
    const rl = createInterface({ input, output });
    return new Promise((done) => {
        rl.on('SIGINT', () => {
            rl.close();
            process.exit(130);
        });
        rl.on('close', () => done(false));
        rl.question(`${question} [y/N] `, (answer) => {
            done(/^y(es)?$/i.test(answer.trim()));
            rl.close();
        });
    });
}
