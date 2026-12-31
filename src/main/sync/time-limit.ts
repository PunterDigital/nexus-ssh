/**
 * Time limits for sync (#7447): a server that stops answering must not hold anything up.
 */

/** `work`, or an error with `message` once `ms` have passed. `onTimeout` stops the work itself. */
export function withTimeLimit<T>(
  work: Promise<T>,
  ms: number,
  message: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(message));
      onTimeout?.();
    }, ms);
    work.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Run `start` and give up when nothing has happened for `ms`. It gets a `progress` function to
 * call for every sign of life, so a big file on a slow line still gets through.
 */
export function withStallLimit<T>(
  start: (progress: () => void) => Promise<T>,
  ms: number,
  message: string,
  onStall?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stalled = () => {
      reject(new Error(message));
      onStall?.();
    };
    let timer = setTimeout(stalled, ms);
    let done = false;
    const settle = () => {
      done = true;
      clearTimeout(timer);
    };
    start(() => {
      if (done) return;
      clearTimeout(timer);
      timer = setTimeout(stalled, ms);
    }).then(
      (value) => {
        settle();
        resolve(value);
      },
      (err: unknown) => {
        settle();
        reject(err);
      },
    );
  });
}
