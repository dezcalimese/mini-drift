declare const brand: unique symbol;

/** Nominal typing: a `Brand<bigint, "UsdValue">` is not assignable from a plain bigint. */
export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type Result<T, E> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: E };

export const ok = <T>(value: T): Result<T, never> => ({ ok: true, value });
export const err = <E>(error: E): Result<never, E> => ({ ok: false, error });

/** Thrown only when a programmer error breaks an invariant that parsing should have guaranteed. */
export class InvariantError extends Error {
  override readonly name = "InvariantError";
}

export function invariant(cond: boolean, message: string): asserts cond {
  if (!cond) throw new InvariantError(message);
}
