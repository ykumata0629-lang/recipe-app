import { fireEvent, render, screen } from '@testing-library/react-native';

import { buildReconcileInput, coverageFromClipResults } from '@/src/lib/videoAnalyzeFlow';
import { initReviewState } from '@/src/lib/videoDraft/reviewState';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { reasonLabel, VideoDraftReview } from './VideoDraftReview';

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

  it('shows a failed clip reason on its own line next to the merged coverage span', async () => {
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
    expect(screen.getByText('失敗 8:30–10:08')).toBeTruthy();
    expect(screen.getByText('8:30–10:08（Gemini 側で解析が失敗しました）')).toBeTruthy();
  });

  it('keeps both reasons when overlapping failed windows merge into one coverage span', async () => {
    const coverage = coverageFromClipResults(
      [
        { start: 0, end: 180, status: 'failed' },
        { start: 170, end: 350, status: 'failed' },
      ],
      520,
    );
    const reconciled = reconcileDraft(
      buildReconcileInput({
        observations: [],
        coverage,
        videoMeta: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: null },
      }),
    );
    expect(reconciled.coverage.failed).toEqual([[0, 350]]);
    const draft = draftWith('塩');
    draft.coverage = {
      processed: [[350, 520]],
      failed: reconciled.coverage.failed,
      unprocessed: [],
      complete: false,
    };
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
        failedClips={[
          { start: 0, end: 180, reasonJa: 'Gemini 側で解析が失敗しました' },
          { start: 170, end: 350, reasonJa: 'Gemini の無料枠の上限に達しました' },
        ]}
      />,
    );
    expect(screen.getByText('失敗 0:00–5:50')).toBeTruthy();
    expect(screen.getByText('0:00–3:00（Gemini 側で解析が失敗しました）')).toBeTruthy();
    expect(screen.getByText('2:50–5:50（Gemini の無料枠の上限に達しました）')).toBeTruthy();
  });

  it('shows each unsent clip on its own line and the range as unprocessed', async () => {
    const draft = draftWith('塩');
    draft.coverage = {
      processed: [[0, 40]],
      failed: [],
      unprocessed: [[40, 80]],
      complete: false,
    };
    const reason = '未開始（アプリが閉じられたため、サーバーに送れませんでした。「動画を解析する」でやり直せます）';
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onConfirm={jest.fn()}
        onCancel={jest.fn()}
        failedClips={[
          { start: 40, end: 60, reasonJa: reason },
          { start: 60, end: 80, reasonJa: reason },
        ]}
      />,
    );
    expect(screen.getByText('未処理 0:40–1:20')).toBeTruthy();
    expect(screen.getByText('未完了')).toBeTruthy();
    expect(screen.getByText(`0:40–1:00（${reason}）`)).toBeTruthy();
    expect(screen.getByText(`1:00–1:20（${reason}）`)).toBeTruthy();
  });

  it('shows the ingredient name for a card-only reason whose row id contains colons', async () => {
    const draft: ReconcileDraft = {
      materials: [
        {
          name: '醤油',
          group: null,
          candidates: [{ amountText: '大さじ1', source: 'video', provenance: 'summary_card' }],
          selectedAmountText: null,
          status: 'video_only',
          aliasOf: ['しょうゆ'],
          flags: ['from_summary_card'],
        },
        {
          name: '砂糖',
          group: null,
          candidates: [{ amountText: '大さじ2', source: 'video', provenance: 'summary_card' }],
          selectedAmountText: null,
          status: 'video_only',
          aliasOf: ['さとう'],
          flags: ['from_summary_card'],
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
      },
    };
    const state = initReviewState(draft);
    expect(state.materials[0]?.id).toContain(':');
    expect(state.materials[0]?.id).toContain('"aliasOf"');
    expect(reasonLabel({ code: 'from_summary_card', rowId: state.materials[0]!.id }, state)).toBe(
      '醤油: 材料カード由来の分量を選んでください',
    );
    expect(reasonLabel({ code: 'from_summary_card', rowId: 'missing-row' }, state)).toBe(
      'この材料: 材料カード由来の分量を選んでください',
    );

    await render(<VideoDraftReview draft={draft} nowMs={() => NOW} onConfirm={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByText('醤油: 材料カード由来の分量を選んでください')).toBeTruthy();
    expect(screen.getByText('砂糖: 材料カード由来の分量を選んでください')).toBeTruthy();
    expect(screen.queryByText(/\{"aliasOf"/)).toBeNull();
    expect(screen.getByText('この内容で確認する')).toBeDisabled();
  });
});
