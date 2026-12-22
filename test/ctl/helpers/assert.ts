// The assertions the ctl tests were written with (Deno's @std/assert), on node:assert. Their
// names and argument orders are kept so the ported tests read as before.
import nodeAssert, { AssertionError } from 'node:assert/strict';

export { AssertionError };

export function assert(expr: unknown, msg?: string): asserts expr {
  if (!expr) throw new AssertionError({ message: msg ?? 'Expected actual: "' + String(expr) + '" to be truthy.' });
}

export function assertFalse(expr: unknown, msg?: string): void {
  if (expr) throw new AssertionError({ message: msg ?? 'Expected actual: "' + String(expr) + '" to be falsy.' });
}

/** Runs a node:assert check; a failure carries `msg` first, as @std/assert's messages did. */
function withMessage(check: () => void, msg?: string): void {
  try {
    check();
  } catch (e) {
    if (msg === undefined) throw e;
    throw new AssertionError({ message: `${msg}\n${(e as Error).message}` });
  }
}

export function assertEquals<T>(actual: T, expected: T, msg?: string): void {
  withMessage(() => nodeAssert.deepStrictEqual(actual, expected), msg);
}

export function assertNotEquals<T>(actual: T, expected: T, msg?: string): void {
  withMessage(() => nodeAssert.notDeepStrictEqual(actual, expected), msg);
}

export function assertStringIncludes(actual: string, expected: string, msg?: string): void {
  if (!String(actual).includes(expected)) {
    throw new AssertionError({ message: msg ?? `Expected actual: "${actual}" to contain: "${expected}".` });
  }
}

export function assertMatch(actual: string, expected: RegExp, msg?: string): void {
  withMessage(() => nodeAssert.match(actual, expected), msg);
}

export function fail(msg?: string): never {
  throw new AssertionError({ message: msg ? `Failed assertion: ${msg}` : 'Failed assertion.' });
}

type ErrorClass<E extends Error> = abstract new (...args: any[]) => E;

function checkError(err: unknown, Class?: ErrorClass<Error>, msgIncludes?: string, msg?: string): void {
  if (!Class) return;
  if (!(err instanceof Class)) {
    const was = (err as { constructor?: { name?: string } } | null)?.constructor?.name ?? typeof err;
    throw new AssertionError({ message: msg ?? `Expected error to be instance of "${Class.name}", but was "${was}".` });
  }
  if (msgIncludes !== undefined && !String((err as Error).message).includes(msgIncludes)) {
    throw new AssertionError({
      message: msg ?? `Expected error message to include "${msgIncludes}", but got "${(err as Error).message}".`,
    });
  }
}

/** As @std/assert: `assertRejects(fn, msg?)` or `assertRejects(fn, ErrorClass, msgIncludes?, msg?)`. */
export async function assertRejects<E extends Error = Error>(
  fn: () => PromiseLike<unknown>,
  classOrMsg?: ErrorClass<E> | string,
  msgIncludes?: string,
  msg?: string,
): Promise<E> {
  const Class = typeof classOrMsg === 'function' ? classOrMsg : undefined;
  if (typeof classOrMsg === 'string') msg = classOrMsg;
  let err: unknown;
  let rejected = false;
  try {
    await fn();
  } catch (e) {
    rejected = true;
    err = e;
  }
  if (!rejected) throw new AssertionError({ message: msg ?? 'Expected function to reject.' });
  checkError(err, Class, msgIncludes, msg);
  return err as E;
}

/** As @std/assert: `assertThrows(fn, msg?)` or `assertThrows(fn, ErrorClass, msgIncludes?, msg?)`. */
export function assertThrows<E extends Error = Error>(
  fn: () => unknown,
  classOrMsg?: ErrorClass<E> | string,
  msgIncludes?: string,
  msg?: string,
): E {
  const Class = typeof classOrMsg === 'function' ? classOrMsg : undefined;
  if (typeof classOrMsg === 'string') msg = classOrMsg;
  let err: unknown;
  let threw = false;
  try {
    fn();
  } catch (e) {
    threw = true;
    err = e;
  }
  if (!threw) throw new AssertionError({ message: msg ?? 'Expected function to throw.' });
  checkError(err, Class, msgIncludes, msg);
  return err as E;
}
