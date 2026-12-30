import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { Alert, StyleSheet } from 'react-native';

import { buildReconcileInput, coverageFromClipResults } from '@/src/lib/videoAnalyzeFlow';
import { initReviewState } from '@/src/lib/videoDraft/reviewState';
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';
import type { ReconcileDraft } from '@/src/shared/reconcile/types';

import { advanceConfirmCycle, clampConfirmCycleIndex, reasonLabel, VideoDraftReview } from './VideoDraftReview';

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
      <VideoDraftReview draft={draftA} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );

    await fireEvent.press(screen.getByText('一つまみ · 動画 · 0:04 目安'));
    expect(screen.getAllByDisplayValue('一つまみ').length).toBeGreaterThan(0);

    await view.rerender(
      <VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.getAllByDisplayValue('塩').length).toBeGreaterThan(0);
    expect(screen.getAllByDisplayValue('一つまみ').length).toBeGreaterThan(0);

    const draftB = draftWith('砂糖');
    await view.rerender(
      <VideoDraftReview draft={draftB} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );

    expect(screen.getAllByDisplayValue('砂糖').length).toBeGreaterThan(0);
    expect(screen.queryByDisplayValue('塩')).toBeNull();
    expect(screen.queryByDisplayValue('一つまみ')).toBeNull();
    const confirm = screen.getByText('この内容で保存');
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
        onSave={jest.fn()}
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
        onSave={jest.fn()}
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
        onSave={jest.fn()}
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
      '醤油: 材料表由来の分量を選んでください',
    );
    expect(reasonLabel({ code: 'from_summary_card', rowId: 'missing-row' }, state)).toBe(
      'この材料: 材料表由来の分量を選んでください',
    );

    await render(<VideoDraftReview draft={draft} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByText('醤油: 材料表由来の分量を選んでください')).toBeTruthy();
    expect(screen.getByText('砂糖: 材料表由来の分量を選んでください')).toBeTruthy();
    expect(screen.getAllByText('材料表の分量を選んでください')).toHaveLength(2);
    expect(screen.getByText('大さじ1 · 材料表')).toBeTruthy();
    expect(screen.getByText('大さじ2 · 材料表')).toBeTruthy();
    expect(screen.queryByText(/材料カード/)).toBeNull();
    expect(screen.queryByText(/\{"aliasOf"/)).toBeNull();
    expect(screen.getByText('この内容で保存')).toBeDisabled();
  });
});

function cardDraft(rows: { name: string; amount: string }[]): ReconcileDraft {
  const draft = draftWith(rows[0]?.name ?? '塩');
  draft.materials = rows.map((row) => ({
    name: row.name,
    group: null,
    candidates: [{ amountText: row.amount, source: 'video' as const, provenance: 'summary_card' as const }],
    selectedAmountText: null,
    status: 'video_only' as const,
    flags: ['from_summary_card'],
  }));
  draft.provenance = {
    video: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
  };
  return draft;
}

function settledDraft(): ReconcileDraft {
  const draft = draftWith('塩');
  draft.materials[0] = {
    name: '塩',
    group: null,
    candidates: [{ amountText: '一つまみ', source: 'video', provenance: 'in_process', absSec: 4 }],
    selectedAmountText: '一つまみ',
    status: 'matched',
    flags: [],
  };
  return draft;
}

function alertButtons(): { text: string; style?: string; onPress?: () => void }[] {
  const call = (Alert.alert as jest.Mock).mock.calls.at(-1);
  return (call?.[2] as { text: string; style?: string; onPress?: () => void }[] | undefined) ?? [];
}

describe('VideoDraftReview confirm summary', () => {
  it('keeps the summary tap cursor inside the reason list', () => {
    expect(clampConfirmCycleIndex(0, 3)).toBe(0);
    expect(clampConfirmCycleIndex(2, 3)).toBe(2);
    expect(clampConfirmCycleIndex(3, 3)).toBe(0);
    expect(clampConfirmCycleIndex(4, 3)).toBe(1);
    expect(clampConfirmCycleIndex(-1, 3)).toBe(0);
    expect(clampConfirmCycleIndex(2, 0)).toBe(0);
    expect(advanceConfirmCycle(0, 3)).toEqual({ current: 0, next: 1 });
    expect(advanceConfirmCycle(2, 3)).toEqual({ current: 2, next: 0 });
    expect(advanceConfirmCycle(2, 2)).toEqual({ current: 0, next: 1 });
    expect(advanceConfirmCycle(1, 4)).toEqual({ current: 1, next: 2 });
    expect(advanceConfirmCycle(0, 0)).toEqual({ current: 0, next: 0 });
  });

  it('shows あとN件確認 while blockers remain and 確認できました when they are gone', async () => {
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const view = await render(
      <VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.getByText('あと1件確認')).toBeTruthy();
    expect(screen.getByText('塩: 分量の食い違いを選ぶか確認してください')).toBeTruthy();
    expect(screen.getByText('分量の食い違いを選ぶか確認してください')).toBeTruthy();
    const card = screen.getByText('分量の食い違いを選ぶか確認してください').parent;
    expect(StyleSheet.flatten(card?.props.style)).toMatchObject({
      borderColor: '#C45C26',
      backgroundColor: '#fff6e8',
    });
    await fireEvent.press(screen.getByText('あと1件確認'));
    expect(screen.getByText('あと1件確認')).toBeTruthy();

    await view.rerender(
      <VideoDraftReview draft={settledDraft()} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.getByText('確認できました')).toBeTruthy();
    expect(screen.getByText('この内容で保存')).not.toBeDisabled();
  });

  it('shows the bulk summary-card action only for two or more unresolved rows', async () => {
    const button = '材料表の分量をまとめて使う';
    const onConfirm = jest.fn();
    const onCancel = jest.fn();
    const view = await render(
      <VideoDraftReview draft={settledDraft()} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.queryByText(button)).toBeNull();

    await view.rerender(
      <VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onSave={onConfirm} onCancel={onCancel} />,
    );
    expect(screen.queryByText(button)).toBeNull();

    await view.rerender(
      <VideoDraftReview
        draft={cardDraft([{ name: '醤油', amount: '大さじ1' }])}
        nowMs={() => NOW}
        onSave={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(screen.queryByText(button)).toBeNull();
    expect(screen.getByText('あと1件確認')).toBeTruthy();

    await view.rerender(
      <VideoDraftReview
        draft={cardDraft([
          { name: '醤油', amount: '大さじ1' },
          { name: '砂糖', amount: '大さじ2' },
        ])}
        nowMs={() => NOW}
        onSave={onConfirm}
        onCancel={onCancel}
      />,
    );
    expect(screen.getByText(button)).toBeTruthy();
    expect(screen.getByText('あと2件確認')).toBeTruthy();
  });

  it('leaves amounts unchanged when the bulk alert is cancelled', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    try {
      await render(
        <VideoDraftReview
          draft={cardDraft([
            { name: '醤油', amount: '大さじ1' },
            { name: '砂糖', amount: '大さじ2' },
          ])}
          nowMs={() => NOW}
          onSave={jest.fn()}
          onCancel={jest.fn()}
        />,
      );
      await fireEvent.press(screen.getByText('材料表の分量をまとめて使う'));
      expect(alert).toHaveBeenCalledWith(
        '材料表の分量をまとめて使う',
        '材料表に載っていた分量を 2 件分、まとめて使いますか？',
        expect.any(Array),
      );
      const buttons = alertButtons();
      expect(buttons.map((button) => button.text)).toEqual(['キャンセル', '使う']);
      expect(buttons[0]).toMatchObject({ style: 'cancel' });
      expect(screen.queryByDisplayValue('大さじ1')).toBeNull();
      expect(screen.queryByDisplayValue('大さじ2')).toBeNull();
      expect(screen.getByText('あと2件確認')).toBeTruthy();
      expect(screen.getByText('この内容で保存')).toBeDisabled();
    } finally {
      alert.mockRestore();
    }
  });

  it('applies summary-card amounts after the alert is confirmed', async () => {
    const onConfirm = jest.fn();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => {});
    try {
      await render(
        <VideoDraftReview
          draft={cardDraft([
            { name: '醤油', amount: '大さじ1' },
            { name: '砂糖', amount: '大さじ2' },
          ])}
          nowMs={() => NOW}
          onSave={onConfirm}
          onCancel={jest.fn()}
          videoId="dQw4w9WgXcQ"
          sourceUrl="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
          modelId="gemini-4-hydrogen"
        />,
      );
      await fireEvent.press(screen.getByText('材料表の分量をまとめて使う'));
      const use = alertButtons().find((button) => button.text === '使う');
      expect(use?.onPress).toEqual(expect.any(Function));
      await act(async () => {
        use?.onPress?.();
      });
      expect(screen.getAllByDisplayValue('大さじ1').length).toBeGreaterThan(0);
      expect(screen.getAllByDisplayValue('大さじ2').length).toBeGreaterThan(0);
      expect(screen.getByText('確認できました')).toBeTruthy();
      expect(screen.queryByText('材料表の分量をまとめて使う')).toBeNull();
      expect(screen.queryByText('材料表の分量を選んでください')).toBeNull();
      const confirm = screen.getByText('この内容で保存');
      expect(confirm).not.toBeDisabled();
      await fireEvent.changeText(screen.getByPlaceholderText('例: カレーライス'), '架空醤油');
      await fireEvent.press(confirm);
      expect(onConfirm).toHaveBeenCalledTimes(1);
    } finally {
      alert.mockRestore();
    }
  });

  it('keeps low-signal fields collapsed until 詳しい情報 is opened', async () => {
    await render(<VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.queryByText('動画 有効')).toBeNull();
    expect(screen.queryByText('概要欄 有効')).toBeNull();
    expect(screen.queryByText('出典の新しさ')).toBeNull();
    expect(screen.queryByText('処理済み 0:00–0:20')).toBeNull();
    expect(screen.getByText('分量の食い違いを選ぶか確認してください')).toBeTruthy();

    await fireEvent.press(screen.getByText('詳しい情報'));
    expect(screen.getByText('出典の新しさ')).toBeTruthy();
    expect(screen.getByText('動画 有効')).toBeTruthy();
    expect(screen.getByText('概要欄 有効')).toBeTruthy();
    expect(screen.getByText('処理済み 0:00–0:20')).toBeTruthy();

    await fireEvent.press(screen.getByText('詳しい情報'));
    expect(screen.queryByText('動画 有効')).toBeNull();
    expect(screen.queryByText('処理済み 0:00–0:20')).toBeNull();
  });

  it('shows source freshness without a tap when it blocks confirm', async () => {
    const expired = settledDraft();
    expired.provenance.video = { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: '2026-05-15T00:00:00.000Z' };
    await render(<VideoDraftReview draft={expired} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByText('動画 期限切れ')).toBeTruthy();
    expect(screen.getByText('出典の新しさ')).toBeTruthy();
    expect(screen.getByText('あと1件確認')).toBeTruthy();
    expect(screen.queryByText('処理済み 0:00–0:20')).toBeNull();
    expect(screen.getByText('この内容で保存')).toBeDisabled();
  });

  it('shows unknown description freshness when it blocks confirm', async () => {
    const unknownDescription = settledDraft();
    unknownDescription.materials[0]!.candidates.push({ amountText: '小さじ1', source: 'description' });
    unknownDescription.provenance = {
      video: { retrievedAt: '2026-05-01T00:00:00.000Z', expiresAt: '2026-07-01T00:00:00.000Z' },
    };
    await render(
      <VideoDraftReview draft={unknownDescription} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />,
    );
    expect(screen.getByText('概要欄 不明')).toBeTruthy();
    expect(screen.queryByText('詳しい情報')).toBeTruthy();
    expect(screen.getAllByText('概要欄 不明')).toHaveLength(1);
  });

  it('hides the bulk action when fewer than two rows can actually be applied', async () => {
    const draft = cardDraft([{ name: '醤油', amount: '大さじ1' }]);
    draft.materials.push({
      name: '砂糖',
      group: null,
      candidates: [
        { amountText: '大さじ1', source: 'video', provenance: 'summary_card' },
        { amountText: '大さじ2', source: 'video', provenance: 'summary_card' },
      ],
      selectedAmountText: null,
      status: 'video_only',
      flags: ['from_summary_card'],
    });
    await render(<VideoDraftReview draft={draft} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByText('あと2件確認')).toBeTruthy();
    expect(screen.queryByText('材料表の分量をまとめて使う')).toBeNull();
  });

  it('keeps incomplete coverage, notices, warnings, and failed clips visible', async () => {
    const draft = settledDraft();
    draft.coverage = { processed: [[0, 10]], failed: [], unprocessed: [[10, 40]], complete: false };
    draft.warnings = ['input_truncated'];
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onSave={jest.fn()}
        onCancel={jest.fn()}
        notice="一部の区間を開始できませんでした"
        failedClips={[{ start: 10, end: 40, reasonJa: 'Gemini 側で解析が失敗しました' }]}
      />,
    );
    expect(screen.getByText('一部の区間を開始できませんでした')).toBeTruthy();
    expect(screen.getByText('未完了')).toBeTruthy();
    expect(screen.getByText('未完了を確認した')).toBeTruthy();
    expect(screen.getByText('処理済み 0:00–0:10')).toBeTruthy();
    expect(screen.getByText('0:10–0:40（Gemini 側で解析が失敗しました）')).toBeTruthy();
    expect(screen.getByText('下書きの警告')).toBeTruthy();
    expect(screen.getByText('入力が途中で切れています')).toBeTruthy();
    expect(screen.getByText('警告を確認した')).toBeTruthy();
    expect(screen.queryByText('動画 有効')).toBeNull();
    expect(screen.getByText('あと2件確認')).toBeTruthy();
  });
});

function quantityMissingDraft(names: { name: string; amount: string | null }[], extra?: ReconcileDraft['materials'][number]): ReconcileDraft {
  const draft = settledDraft();
  draft.materials = names.map((row) => ({
    name: row.name,
    group: null,
    candidates: [],
    selectedAmountText: row.amount,
    status: 'quantity_missing' as const,
    flags: [],
  }));
  if (extra) draft.materials.push(extra);
  return draft;
}

describe('VideoDraftReview one-screen save', () => {
  it('shows the batch confirm only for two or more missing quantities and leaves amounts unchanged', async () => {
    const single = quantityMissingDraft([{ name: '塩', amount: null }]);
    const view = await render(
      <VideoDraftReview draft={single} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />,
    );
    expect(screen.queryByText(/分量不明の材料をまとめて確認/)).toBeNull();
    expect(screen.getByText('この行を確認した')).toBeTruthy();

    const mixed = quantityMissingDraft(
      [
        { name: '塩', amount: null },
        { name: '砂糖', amount: '少々' },
      ],
      {
        name: '醤油',
        group: null,
        candidates: [
          { amountText: '大さじ1', source: 'video', provenance: 'in_process', absSec: 4 },
          { amountText: '大さじ2', source: 'description' },
        ],
        selectedAmountText: null,
        status: 'quantity_conflict',
        flags: [],
      },
    );
    await view.rerender(<VideoDraftReview draft={mixed} nowMs={() => NOW} onSave={jest.fn()} onCancel={jest.fn()} />);
    expect(screen.getByText('分量不明の材料をまとめて確認（2件）')).toBeTruthy();
    expect(screen.getAllByDisplayValue('少々').length).toBeGreaterThan(0);
    await fireEvent.press(screen.getByText('分量不明の材料をまとめて確認（2件）'));
    expect(screen.queryByText(/分量不明の材料をまとめて確認/)).toBeNull();
    expect(screen.queryByDisplayValue('適量')).toBeNull();
    expect(screen.getAllByDisplayValue('少々').length).toBeGreaterThan(0);
    expect(screen.getByText('醤油: 分量の食い違いを選ぶか確認してください')).toBeTruthy();
    expect(screen.getByText('この内容で保存')).toBeDisabled();
  });

  it('does not save while a confirm is still required', async () => {
    const onSave = jest.fn();
    await render(<VideoDraftReview draft={draftWith('塩')} nowMs={() => NOW} onSave={onSave} onCancel={jest.fn()} />);
    const save = screen.getByText('この内容で保存');
    expect(save).toBeDisabled();
    await fireEvent.press(save);
    expect(onSave).not.toHaveBeenCalled();
  });

  it('does not save when the title is empty', async () => {
    const onSave = jest.fn();
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    try {
      await render(
        <VideoDraftReview
          draft={settledDraft()}
          nowMs={() => NOW}
          onSave={onSave}
          onCancel={jest.fn()}
          videoId="dQw4w9WgXcQ"
          sourceUrl="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
          modelId="gemini-4-hydrogen"
        />,
      );
      await fireEvent.press(screen.getByText('この内容で保存'));
      expect(onSave).not.toHaveBeenCalled();
      expect(alert).toHaveBeenCalledWith('入力エラー', 'タイトルを入力してください');
    } finally {
      alert.mockRestore();
    }
  });

  it('saves once from the review screen with the edit-screen ingredient note and gemini metadata', async () => {
    const onSave = jest.fn(async () => undefined);
    await render(
      <VideoDraftReview
        draft={settledDraft()}
        nowMs={() => NOW}
        onSave={onSave}
        onCancel={jest.fn()}
        initialTitle="星空シチュー"
        sourceUrl="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
        videoId="dQw4w9WgXcQ"
        modelId="gemini-4-hydrogen"
      />,
    );
    expect(screen.getByDisplayValue('星空シチュー')).toBeTruthy();
    const save = screen.getByText('この内容で保存');
    expect(save).not.toBeDisabled();
    await fireEvent.press(save);
    await fireEvent.press(screen.getByText('保存中…'));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      title: '星空シチュー',
      servings_unknown: true,
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      ingredients: [{ name: '塩', quantity: null, unit: null, note: '一つまみ' }],
      steps: [{ text: '混ぜる' }],
      api: {
        api_source: 'gemini_video',
        api_video_id: 'dQw4w9WgXcQ',
        api_model_id: 'gemini-4-hydrogen',
        api_fetched_at: '2026-05-01T00:00:00.000Z',
        api_expires_at: null,
      },
    });
  });

  it('keeps 未完了を確認した and 警告を確認した on screen before save', async () => {
    const draft = settledDraft();
    draft.coverage = { processed: [[0, 10]], failed: [], unprocessed: [[10, 20]], complete: false };
    draft.warnings = ['input_truncated'];
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onSave={jest.fn()}
        onCancel={jest.fn()}
        initialTitle="星空シチュー"
      />,
    );
    expect(screen.getByText('未完了を確認した')).toBeTruthy();
    expect(screen.getByText('警告を確認した')).toBeTruthy();
    expect(screen.getByText('この内容で保存')).toBeDisabled();
  });

  it('shows 保存エラー and lets the person save again when save throws', async () => {
    const alert = jest.spyOn(Alert, 'alert').mockImplementation(() => undefined);
    const onSave = jest.fn(async () => {
      throw new Error('ディスクがいっぱいです');
    });
    try {
      await render(
        <VideoDraftReview
          draft={settledDraft()}
          nowMs={() => NOW}
          onSave={onSave}
          onCancel={jest.fn()}
          initialTitle="星空シチュー"
          sourceUrl="https://www.youtube.com/watch?v=dQw4w9WgXcQ"
          videoId="dQw4w9WgXcQ"
          modelId="gemini-4-hydrogen"
        />,
      );
      await fireEvent.press(screen.getByText('この内容で保存'));
      await waitFor(() => expect(alert).toHaveBeenCalledWith('保存エラー', 'ディスクがいっぱいです'));
      expect(onSave).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('保存中…')).toBeNull();
      await fireEvent.press(screen.getByText('この内容で保存'));
      expect(onSave).toHaveBeenCalledTimes(2);
    } finally {
      alert.mockRestore();
    }
  });

  it('explains clips left unparsed after consent was revoked and still requires 未完了を確認した', async () => {
    const draft = settledDraft();
    draft.coverage = { processed: [[0, 20]], failed: [], unprocessed: [[20, 40]], complete: false };
    const onSave = jest.fn();
    await render(
      <VideoDraftReview
        draft={draft}
        nowMs={() => NOW}
        onSave={onSave}
        onCancel={jest.fn()}
        initialTitle="星空シチュー"
        notice="同意が取り消されたため、残りの区間は解析していません。"
        failedClips={[{ start: 20, end: 40, reasonJa: '同意が取り消されたため、この区間は解析していません' }]}
      />,
    );
    expect(screen.getByText('同意が取り消されたため、残りの区間は解析していません。')).toBeTruthy();
    expect(screen.getByText('0:20–0:40（同意が取り消されたため、この区間は解析していません）')).toBeTruthy();
    expect(screen.getByText('未完了を確認した')).toBeTruthy();
    expect(screen.getByText('この内容で保存')).toBeDisabled();
    await fireEvent.press(screen.getByText('この内容で保存'));
    expect(onSave).not.toHaveBeenCalled();
  });
});
