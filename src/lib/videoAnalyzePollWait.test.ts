import { AppState } from 'react-native';

import {
  VIDEO_ANALYZE_SERVER_HINT,
  waitForClipPoll,
  waitUntilPollOrForeground,
  type PollActivity,
} from './videoAnalyzePollWait';

jest.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: jest.fn(),
  },
}));

const addEventListener = jest.mocked(AppState.addEventListener);

describe('VIDEO_ANALYZE_SERVER_HINT', () => {
  it('says analysis continues on the server after the app is closed', () => {
    expect(VIDEO_ANALYZE_SERVER_HINT).toBe(
      '解析はサーバーで進みます。アプリを閉じても大丈夫です。あとで開くと結果を受け取れます。',
    );
    expect(VIDEO_ANALYZE_SERVER_HINT.includes('通知')).toBe(false);
    expect(VIDEO_ANALYZE_SERVER_HINT.includes('開いている間だけ')).toBe(false);
  });
});

describe('waitUntilPollOrForeground', () => {
  function harness() {
    let listener: ((next: PollActivity) => void) | null = null;
    let now = 0;
    const timers: { at: number; cb: () => void; cancelled: boolean }[] = [];
    const sleep = (ms: number) =>
      waitUntilPollOrForeground(ms, {
        subscribeActivity(next) {
          listener = next;
          return () => {
            if (listener === next) listener = null;
          };
        },
        schedule(callback, delay) {
          const timer = { at: now + delay, cb: callback, cancelled: false };
          timers.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
      });
    return {
      sleep,
      emit(next: PollActivity) {
        listener?.(next);
      },
      async advance(ms: number) {
        now += ms;
        const due = timers.filter((timer) => !timer.cancelled && timer.at <= now);
        for (const timer of due) timer.cancelled = true;
        for (const timer of due) timer.cb();
        for (let i = 0; i < 8; i += 1) await Promise.resolve();
      },
      pending() {
        return timers.some((timer) => !timer.cancelled);
      },
    };
  }

  it('waits out the interval while the app stays active', async () => {
    const clock = harness();
    let resolved = false;
    const pending = clock.sleep(8000).then(() => {
      resolved = true;
    });
    await clock.advance(7999);
    expect(resolved).toBe(false);
    expect(clock.pending()).toBe(true);
    await clock.advance(1);
    await pending;
    expect(resolved).toBe(true);
  });

  it('ends the wait when the app becomes active and ignores background', async () => {
    const clock = harness();
    let resolved = false;
    const pending = clock.sleep(8000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    clock.emit('background');
    clock.emit('inactive');
    await Promise.resolve();
    expect(resolved).toBe(false);
    clock.emit('active');
    await pending;
    expect(resolved).toBe(true);
    expect(clock.pending()).toBe(false);
  });

  it('waits the full interval when subscribeActivity reports active immediately', async () => {
    let now = 0;
    const timers: { at: number; cb: () => void; cancelled: boolean }[] = [];
    let removed = false;
    const sleep = (ms: number) =>
      waitUntilPollOrForeground(ms, {
        initialActivity: 'active',
        subscribeActivity(next) {
          next('active');
          return () => {
            removed = true;
          };
        },
        schedule(callback, delay) {
          const timer = { at: now + delay, cb: callback, cancelled: false };
          timers.push(timer);
          return () => {
            timer.cancelled = true;
          };
        },
      });
    let resolved = false;
    const pending = sleep(8000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    expect(removed).toBe(false);
    now += 7999;
    const early = timers.filter((timer) => !timer.cancelled && timer.at <= now);
    expect(early).toHaveLength(0);
    now += 1;
    const due = timers.filter((timer) => !timer.cancelled && timer.at <= now);
    for (const timer of due) timer.cancelled = true;
    for (const timer of due) timer.cb();
    await pending;
    expect(resolved).toBe(true);
    expect(removed).toBe(true);
  });

  it('ends immediately when the first callback returns from background, and drops the timer', async () => {
    let removed = false;
    let scheduled = false;
    const pending = waitUntilPollOrForeground(8000, {
      initialActivity: 'background',
      subscribeActivity(next) {
        next('active');
        return () => {
          removed = true;
        };
      },
      schedule() {
        scheduled = true;
        return () => {};
      },
    });
    await pending;
    expect(removed).toBe(true);
    expect(scheduled).toBe(false);
  });
});

describe('waitForClipPoll', () => {
  afterEach(() => {
    jest.useRealTimers();
    addEventListener.mockReset();
    AppState.currentState = 'active';
  });

  it('subscribes to AppState and polls as soon as it is active again', async () => {
    jest.useFakeTimers();
    AppState.currentState = 'background';
    let handler: ((state: string) => void) | null = null;
    const remove = jest.fn();
    addEventListener.mockImplementation((_type, next) => {
      handler = next;
      return { remove } as unknown as ReturnType<typeof AppState.addEventListener>;
    });

    let resolved = false;
    const pending = waitForClipPoll(8000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(addEventListener).toHaveBeenCalledWith('change', expect.any(Function));
    expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(7999);
    expect(resolved).toBe(false);

    handler?.('active');
    await pending;
    expect(resolved).toBe(true);
    expect(remove).toHaveBeenCalled();
  });

  it('waits the full interval when AppState emits active immediately while already active', async () => {
    jest.useFakeTimers();
    AppState.currentState = 'active';
    const remove = jest.fn();
    addEventListener.mockImplementation((_type, next) => {
      next('active');
      return { remove } as unknown as ReturnType<typeof AppState.addEventListener>;
    });
    let resolved = false;
    const pending = waitForClipPoll(8000).then(() => {
      resolved = true;
    });
    await Promise.resolve();
    expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(7999);
    expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(resolved).toBe(true);
    expect(remove).toHaveBeenCalled();
  });

  it('resolves only after the interval when AppState stays quiet', async () => {
    jest.useFakeTimers();
    addEventListener.mockImplementation(() => ({ remove: jest.fn() }) as unknown as ReturnType<typeof AppState.addEventListener>);
    let resolved = false;
    const pending = waitForClipPoll(8000).then(() => {
      resolved = true;
    });
    await jest.advanceTimersByTimeAsync(7999);
    expect(resolved).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await pending;
    expect(resolved).toBe(true);
  });
});
