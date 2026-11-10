import { AppState, type AppStateStatus } from 'react-native';

/**
 * Shown before and during clip analysis. Work only advances while this
 * process is running timers, so the screen has to stay open.
 */
export const VIDEO_ANALYZE_FOREGROUND_HINT =
  '解析はアプリを開いている間だけ進みます。画面を点灯したまま、この画面を前面にしておいてください。';

export type PollActivity = AppStateStatus;

export type PollWaitDeps = {
  /** Later activity changes. May also emit the current state immediately. */
  subscribeActivity: (listener: (next: PollActivity) => void) => () => void;
  schedule: (callback: () => void, ms: number) => () => void;
  /** State before this wait. The app adapter passes AppState.currentState. */
  initialActivity?: PollActivity;
};

/**
 * Resolves after `ms`, or sooner when activity transitions into `active`
 * from `inactive` or `background`. An `active` callback that is already
 * the current state does not end the wait. Background and inactive do not either.
 */
export function waitUntilPollOrForeground(ms: number, deps: PollWaitDeps): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let unsubscribe = () => {};
    let cancelTimer = () => {};
    let previous: PollActivity | undefined = deps.initialActivity;
    const finish = () => {
      if (settled) return;
      settled = true;
      unsubscribe();
      cancelTimer();
      resolve();
    };
    unsubscribe = deps.subscribeActivity((next) => {
      const prior = previous;
      previous = next;
      if (next === 'active' && (prior === 'inactive' || prior === 'background')) finish();
    });
    if (settled) {
      unsubscribe();
      return;
    }
    cancelTimer = deps.schedule(finish, ms);
  });
}

const ACTIVITY: readonly PollActivity[] = ['active', 'background', 'inactive', 'extension', 'unknown'];

function currentActivity(): PollActivity | undefined {
  const value = AppState.currentState;
  return ACTIVITY.find((status) => status === value);
}

/** Poll gap that ends early when React Native returns to the foreground. */
export function waitForClipPoll(ms: number): Promise<void> {
  return waitUntilPollOrForeground(ms, {
    initialActivity: currentActivity(),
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
