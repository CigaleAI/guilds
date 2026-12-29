/** A nullable numeric column as a number, or null when it is null or absent. */
export function numberOrNull(value: string | number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** A setting's value as a positive integer. `refuse` makes the error for one that is not, from why. */
export function positiveInteger(value: number, refuse: (reason: string) => Error): number {
  if (!Number.isInteger(value) || value < 1) {
    throw refuse("must be a positive integer");
  }
  return value;
}

/** A setting's value as a positive integer up to `limit`. `refuse` makes the error for one that is not, from why. */
export function positiveIntegerUpTo(limit: number, value: number, refuse: (reason: string) => Error): number {
  if (positiveInteger(value, refuse) > limit) {
    throw refuse(`must be at most ${limit}`);
  }
  return value;
}
