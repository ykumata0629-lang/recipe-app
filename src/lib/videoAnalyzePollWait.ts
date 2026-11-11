import { AppState, type AppStateStatus } from 'react-native';

/**
 * Shown before and during clip analysis. Each clip is a server-side Gemini
 * job. Closing the app does not stop jobs that have already started.
 * Opening it later only collects the finished results.
 */
export const VIDEO_ANALYZE_SERVER_HINT =
  '解析はサーバーで進みます。アプリを閉じても大丈夫です。あとで開くと結果を受け取れます。';

/** Shown next to resume. Resume only collects handles that were already started. */
export const VIDEO_ANALYZE_RESUME_HINT =
  'サーバーで進んでいた解析の結果を受け取ります（回数は減りません）。';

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
 * The wait is only the client's gap between status rounds. Ending it early
 * lets the next round collect clips that finished on the server while the
 * app was away. It does not start or advance the Gemini job.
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

/**
 * Gap between status rounds. Wakes early when the app returns to the
 * foreground so finished server results are collected immediately.
 */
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
