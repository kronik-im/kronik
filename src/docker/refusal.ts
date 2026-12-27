/** A request the agent may not make, or that can't be made. The message says why. */
export class Refusal extends Error {
    constructor(
        message: string,
        /** The HTTP status to answer with. */
        readonly status = 403,
    ) {
        super(message);
    }
}

export function refuse(message: string, status?: number): never {
    throw new Refusal(message, status);
}
