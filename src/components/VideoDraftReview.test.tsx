import { fireEvent, render, screen } from '@testing-library/react-native';

import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { VideoDraftReview } from './VideoDraftReview';

const NOW = Date.parse('2026-06-01T00:00:00.000Z');

function draftWith(name: string): ReconcileDraft {
  return {
    materials: [
      {
        name,
        group: null,
        candidates: [
          { amountText: '一つまみ', source: 'video', provenance: 'in_process', absSec: 4 },
          { amountText: '小さじ1', source: 'description' },
        ],
        selectedAmountText: null,
        status: 'quantity_conflict',
        flags: [],
      },
    ],
    steps: [
      {
        text: '混ぜる',
        absSec: 10,
        timeLabel: '目安',
        clipId: 'clip-a',
        provenance: 'in_process',
        sources: [{ clipId: 'clip-a', absSec: 10, provenance: 'in_process' }],
        flags: [],
      },
    ],
    coverage: { processed: [[0, 20]], failed: [], unprocessed: [], complete: true },
    warnings: [],
    provenance: {
      video: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
      description: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
    },
  };
}

describe('VideoDraftReview draft identity', () => {
  it('replaces rows when the draft changes and keeps edits for the same content', async () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const draftA = draftWith('塩');
    const view = await render(
      <VideoDraftReview draft={draftA} nowMs={() => NOW} onConfirm={onConfirm} onCancel={onCancel} />,
    );

    await fireEvent.press(screen.getByText('一つまみ · 動画 · 0:04 目安'));
    expect(screen.getByDisplayValue('一つまみ')).toBeTruthy();

    await view.rerender(
      <VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onConfirm={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.getByDisplayValue('塩')).toBeTruthy();
    expect(screen.getByDisplayValue('一つまみ')).toBeTruthy();

    const draftB = draftWith('砂糖');
    await view.rerender(
      <VideoDraftReview draft={draftB} nowMs={() => NOW} onConfirm={onConfirm} onCancel={onCancel} />,
    );

    expect(screen.getByDisplayValue('砂糖')).toBeTruthy();
    expect(screen.queryByDisplayValue('塩')).toBeNull();
    expect(screen.queryByDisplayValue('一つまみ')).toBeNull();
    const confirm = screen.getByText('この内容で確認する');
    expect(confirm).toBeDisabled();
    await fireEvent.press(confirm);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('appends the Japanese reason to a failed coverage range', async () => {
    const draft = draftWith('塩');
    draft.coverage = { processed: [[0, 510]], failed: [[510, 608]], unprocessed: [], complete: false };
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
        failedClips={[{ start: 510, end: 608, reasonJa: 'Gemini 側で解析が失敗しました' }]}
      />,
    );
    expect(screen.getByText('失敗 8:30–10:08（Gemini 側で解析が失敗しました）')).toBeTruthy();
  });
});
