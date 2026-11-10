import { AppState, type AppStateStatus } from 'react-native';

/**
 * Shown before and during clip analysis. Work only advances while this
 * process is running timers, so the screen has to stay open.
 */
export const VIDEO_ANALYZE_FOREGROUND_HINT =
  '解析はアプリを開いている間だけ進みます。画面を点灯したまま、この画面を前面にしておいてください。';

export type PollActivity = AppStateStatus;

export type PollWaitDeps = {
  /** Fires on later activity changes. Must not emit the current state immediately. */
  subscribeActivity: (listener: (next: PollActivity) => void) => () => void;
  schedule: (callback: () => void, ms: number) => () => void;
};

/**
 * Resolves after `ms`, or sooner when the app becomes active again.
 * A transition to background or inactive does not end the wait.
 */
export function waitUntilPollOrForeground(ms: number, deps: PollWaitDeps): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    let cancelTimer = () => {};
    const finish = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      cancelTimer();
      resolve();
    };
    unsubscribe = deps.subscribeActivity((next) => {
      if (next === 'active') finish();
    });
    cancelTimer = deps.schedule(finish, ms);
  });
}

/** Poll gap that ends early when React Native returns to the foreground. */
export function waitForClipPoll(ms: number): Promise<void> {
  return waitUntilPollOrForeground(ms, {
    subscribeActivity(listener) {
      const subscription = AppState.addEventListener('change', listener);
      return () => subscription.remove();
    },
    schedule(callback, delay) {
      const id = setTimeout(callback, delay);
      return () => clearTimeout(id);
    },
  });
}
