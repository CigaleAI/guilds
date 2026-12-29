/** A nullable numeric column as a number, or null when it is null or absent. */
export function numberOrNull(value: string | number | null | undefined): number | null {
  return value === null || value === undefined ? null : Number(value);
}

/** The largest number a PostgreSQL `integer` holds, and the largest a setting takes: a `bigint` holds any sum of them. */
export const LARGEST_SETTING = 2_147_483_647;

/** A setting's value as a positive integer the database stores. `refuse` makes the error for one that is not, from why. */
export function positiveInteger(value: number, refuse: (reason: string) => Error): number {
  if (!Number.isInteger(value) || value < 1) {
    throw refuse("must be a positive integer");
  }
  if (value > LARGEST_SETTING) {
    throw refuse(`must be at most ${LARGEST_SETTING}`);
  }
  return value;
}
