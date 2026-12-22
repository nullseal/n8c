/**
 * The file system errors that the Runner reports, as classes of `ctl`'s own. `RealRunner` turns
 * the runtime's errors into these (`fsError`), so modules, `FakeRunner` and tests tell a missing
 * file from a refused one without knowing which runtime runs them.
 */
export class NotFoundError extends Error {
  override name = "NotFound";
}
export class AlreadyExistsError extends Error {
  override name = "AlreadyExists";
}
export class PermissionDeniedError extends Error {
  override name = "PermissionDenied";
}
export class NotADirectoryError extends Error {
  override name = "NotADirectory";
}

/** The class of `ctl` for a Node.js file system error code, or null for any other error. */
const BY_CODE: Record<string, new (message: string) => Error> = {
  ENOENT: NotFoundError,
  EEXIST: AlreadyExistsError,
  EACCES: PermissionDeniedError,
  EPERM: PermissionDeniedError,
  ENOTDIR: NotADirectoryError,
};

/**
 * `e` as one of the classes above when it is a Node.js file system error with a known code, with
 * the same message; any other value as it is.
 */
export function fsError(e: unknown): unknown {
  const code = (e as { code?: unknown } | null)?.code;
  const Class = typeof code === "string" ? BY_CODE[code] : undefined;
  if (!Class) return e;
  const mapped = new Class((e as Error).message);
  (mapped as Error & { code?: string }).code = code as string;
  return mapped;
}
