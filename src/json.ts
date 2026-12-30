// Checks on what comes from outside, which types can't see: the JSON that
// Herdr, converse and config files give, and errors as they are caught.

/** A JSON object, whose values aren't checked yet. */
export type JsonObject = Record<string, unknown>;

/** Whether `x` is one: neither a list nor null. */
export const isObject = (x: unknown): x is JsonObject => x !== null && typeof x === 'object' && !Array.isArray(x);

export const isStrings = (x: unknown): x is string[] => Array.isArray(x) && x.every((s) => typeof s === 'string');

/** Whether `x` is an object that maps names to strings. */
export const isStringMap = (x: unknown): x is Record<string, string> => isObject(x) && isStrings(Object.values(x));

/** An object with the strings `R`, and the strings `O` that may be null or missing. */
export type Fields<R extends string, O extends string = never> = { [K in R]: string } & { [K in O]?: string | null };

/**
 * `x`, once it's known to be an object with those fields. Its other fields stay.
 * Throws otherwise, naming the field but not its value, which may be private.
 */
export function fields<R extends string, O extends string = never>(
    x: unknown,
    what: string,
    required: readonly R[],
    optional: readonly O[] = [],
): Fields<R, O> {
    checkFields(x, what, required, optional);
    return x;
}

function checkFields<R extends string, O extends string>(x: unknown, what: string, required: readonly R[], optional: readonly O[]): asserts x is Fields<R, O> {
    if (!isObject(x)) throw new Error(`${what} is not an object`);
    for (const k of required) if (typeof x[k] !== 'string') throw new Error(`${what} has no "${k}", or one that isn't a string`);
    for (const k of optional) if (x[k] !== undefined && x[k] !== null && typeof x[k] !== 'string') throw new Error(`${what} has a "${k}" that isn't a string`);
}

/** `x`, once it's known to be a list. */
export function listOf(x: unknown, what: string): unknown[] {
    if (!Array.isArray(x)) throw new Error(`${what} is not a list`);
    return x;
}

/** The exit status that an error asks for, if it does. */
export const exitOf = (e: unknown): number | undefined => (e instanceof Error && 'exit' in e && typeof e.exit === 'number' ? e.exit : undefined);

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The code of a system error ("ENOENT"), if it is one. */
export const codeOf = (e: unknown): string | undefined => (e instanceof Error && 'code' in e && typeof e.code === 'string' ? e.code : undefined);
