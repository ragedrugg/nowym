/** Мелкие async-утилиты общего назначения. */

/** Пауза. Если передан signal — резолвится досрочно при abort (без reject). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const t = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
}

/** Прерываемый sleep: `sleep(ms)` ждёт, `wake()` будит текущий sleep досрочно
 * (без reject). Один in-flight таймер: wake всегда указывает на последний
 * запущенный sleep. */
export function createInterruptibleSleep(): {
  sleep: (ms: number) => Promise<void>;
  wake: () => void;
} {
  let wake: (() => void) | null = null;
  const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(() => {
        wake = null;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(t);
        wake = null;
        resolve();
      };
    });
  return { sleep, wake: () => wake?.() };
}

/** Реджектит промис, если он не успел за ms. Сам по себе работу НЕ отменяет —
 * для отмены осиротевшей работы заведи AbortController и вызови abort() в catch. */
export function withTimeout<T>(p: Promise<T>, ms: number, label = "timeout"): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(label)), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e) => {
        clearTimeout(t);
        reject(e);
      },
    );
  });
}

/** Периодическая фоновая задача: первый прогон через firstDelayMs, дальше раз в
 * intervalMs. Таймеры unref — не держат процесс. Возвращает stop(). Нужна там,
 * где голый setInterval при частых рестартах не доживал бы до первого прогона. */
export function schedulePeriodic(fn: () => void, firstDelayMs: number, intervalMs: number): () => void {
  let interval: ReturnType<typeof setInterval> | null = null;
  const first = setTimeout(() => {
    fn();
    interval = setInterval(fn, intervalMs);
    interval.unref?.();
  }, firstDelayMs);
  first.unref?.();
  return () => {
    clearTimeout(first);
    if (interval !== null) clearInterval(interval);
  };
}
