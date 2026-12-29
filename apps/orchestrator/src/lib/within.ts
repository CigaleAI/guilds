/** Work that did not end in the time it was given. */
export class TimeoutError extends Error {
  constructor(what: string, ms: number) {
    super(`${what} took more than ${ms / 1000} seconds`);
    this.name = "TimeoutError";
  }
}

/** What `work` gives, when it ends within `ms`; throws `TimeoutError`, naming it `what`, otherwise. The work is not stopped. */
export async function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(what, ms)), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}
