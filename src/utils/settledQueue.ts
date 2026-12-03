/**
 * Yields each added promise's value in the order the promises fulfill,
 * including promises added while draining. Added promises must not reject.
 * Each promise gets one reaction; racing the queue would add one per pass.
 */
export const settledQueue = <T>() => {
  const fulfilled: T[] = [];
  let pending = 0;
  let wake = () => {};

  const add = (promise: Promise<T>) => {
    pending += 1;
    promise.then((value) => {
      fulfilled.push(value);
      wake();
    });
  };

  async function* drain() {
    while (pending > 0) {
      if (fulfilled.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      pending -= 1;
      yield fulfilled.shift() as T;
    }
  }

  return { add, drain };
};
