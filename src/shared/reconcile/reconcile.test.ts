import { reconcileDraft } from './reconcile';
import type { ReconcileInput, SourceMeta, VideoObservation } from './types';

const VIDEO_META: SourceMeta = {
  retrievedAt: '2024-03-01T00:00:00.000Z',
  expiresAt: '2024-03-31T00:00:00.000Z',
};
const DESC_META: SourceMeta = {
  retrievedAt: '2024-04-02T12:00:00.000Z',
  expiresAt: null,
};

function material(
  partial: Partial<VideoObservation> & Pick<VideoObservation, 'name' | 'absSec'>,
): VideoObservation {
  return {
    kind: 'material',
    amountText: null,
    group: null,
    evidence: 'audio',
    clipId: 'clip-a',
    provenance: 'in_process',
    ...partial,
  };
}

describe('synthetic reconcileDraft (fictional 星空シチュー)', () => {
  it('keeps a video-only draft when the description is absent and quantities are missing', () => {
    const input: ReconcileInput = {
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 30]], failed: [], durationSec: 30 },
        observations: [
          material({ name: '星塩', absSec: 4, amountText: null }),
          material({ name: '月光油', absSec: 8, amountText: '適量', evidence: 'onscreen' }),
        ],
      },
    };
    const out = reconcileDraft(input);
    expect(out.warnings).toContain('description_absent');
    expect(out.warnings).not.toContain('video_incomplete');
    expect(out.coverage.complete).toBe(true);
    expect(out.materials.map((row) => [row.name, row.status, row.selectedAmountText])).toEqual([
      ['星塩', 'video_only', null],
      ['月光油', 'video_only', '適量'],
    ]);
    expect(out.provenance.video).toEqual(VIDEO_META);
    expect(out.provenance.description).toBeUndefined();
  });

  it('does not merge a short substring false match such as 肉 vs 牛頬肉', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 10]], failed: [], durationSec: 10 },
        observations: [
          material({ name: '肉', absSec: 1, amountText: '200g' }),
          material({ name: '牛頬肉', absSec: 2, amountText: '200g' }),
        ],
      },
    });
    expect(out.materials.map((row) => row.name)).toEqual(['肉', '牛頬肉']);
    expect(out.materials.every((row) => row.status === 'video_only' && row.aliasOf == null)).toBe(true);
    expect(out.warnings).not.toContain('aliases_present');
  });

  it('flags alias pairs and brand-stripped names without merging them', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 20]], failed: [], durationSec: 20 },
        observations: [
          material({ name: '小麦粉', absSec: 1, amountText: '大さじ2' }),
          material({ name: '「味の素KKコンソメ」固形タイプ', absSec: 3, amountText: '1個' }),
          material({ name: '粗月光塩', absSec: 6, amountText: 'ひとつまみ' }),
        ],
      },
      description: {
        meta: DESC_META,
        lines: [
          { name: '薄力粉', amountText: '大さじ2', group: null },
          { name: 'コンソメ', amountText: '1個', group: null },
          { name: '月光塩', amountText: 'ひとつまみ', group: null },
        ],
      },
    });
    const byName = Object.fromEntries(out.materials.map((row) => [row.name, row]));
    expect(byName['小麦粉'].status).toBe('alias_candidate');
    expect(byName['薄力粉'].status).toBe('alias_candidate');
    expect(byName['小麦粉'].aliasOf).toEqual(['薄力粉']);
    expect(byName['薄力粉'].aliasOf).toEqual(['小麦粉']);
    expect(byName['小麦粉'].selectedAmountText).toBe('大さじ2');
    expect(byName['コンソメ'].aliasOf).toEqual(['「味の素KKコンソメ」固形タイプ']);
    expect(byName['「味の素KKコンソメ」固形タイプ'].status).toBe('alias_candidate');
    expect(byName['月光塩'].aliasOf).toBeUndefined();
    expect(byName['粗月光塩'].aliasOf).toBeUndefined();
    expect(byName['月光塩'].status).toBe('description_only');
    expect(byName['粗月光塩'].status).toBe('video_only');
    expect(out.materials).toHaveLength(6);
    expect(out.warnings).toContain('aliases_present');
  });

  it('does not auto-select a quantity conflict and preserves raw ranges', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 5]], failed: [], durationSec: 5 },
        observations: [material({ name: '星屑粉', absSec: 1, amountText: '800〜900g' })],
      },
      description: {
        meta: DESC_META,
        lines: [{ name: '星屑粉', amountText: '300g程度', group: null }],
      },
    });
    const row = out.materials[0];
    expect(row.status).toBe('quantity_conflict');
    expect(row.selectedAmountText).toBeNull();
    expect(row.candidates.map((c) => c.amountText)).toEqual(['800〜900g', '300g程度']);
    expect(out.warnings).toContain('quantity_conflicts');
  });

  it('splits the same name across groups and keeps repeated water as separate candidates', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 100]], failed: [], durationSec: 100 },
        observations: [
          material({ name: '水', absSec: 1, amountText: '600cc', group: null }),
          material({ name: '水', absSec: 40, amountText: '600cc', group: null }),
          material({ name: '水', absSec: 80, amountText: '600cc', group: null }),
          material({ name: '水', absSec: 10, amountText: '600cc', group: 'ソース' }),
          material({ name: '水', absSec: 12, amountText: '60cc', group: 'キャラメリゼ' }),
        ],
      },
    });
    expect(out.materials.map((row) => [row.group, row.candidates.length, row.selectedAmountText])).toEqual([
      [null, 3, '600cc'],
      ['ソース', 1, '600cc'],
      ['キャラメリゼ', 1, '60cc'],
    ]);
  });

  it('dedups one in-process event inside 5s and still attaches a summary card', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 20]], failed: [], durationSec: 20 },
        observations: [
          material({
            name: '星油',
            absSec: 10,
            amountText: '大さじ1',
            evidence: 'audio',
            clipId: 'c1',
            clipStartSec: 0,
            clipEndSec: 16,
          }),
          material({
            name: '星油',
            absSec: 14,
            amountText: '大さじ1',
            evidence: 'onscreen',
            clipId: 'c2',
            clipStartSec: 8,
            clipEndSec: 20,
          }),
          material({
            name: '星油',
            absSec: 12,
            amountText: '大さじ1',
            provenance: 'summary_card',
            evidence: 'onscreen',
          }),
        ],
      },
    });
    const row = out.materials[0];
    expect(row.candidates).toHaveLength(2);
    expect(row.candidates[0]).toMatchObject({ evidence: 'both', provenance: 'in_process', absSec: 10 });
    expect(row.candidates[1].provenance).toBe('summary_card');
    expect(row.flags).toContain('from_summary_card');
    expect(row.selectedAmountText).toBe('大さじ1');
  });

  it('offers a description fill without treating it as video-confirmed', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 8]], failed: [], durationSec: 8 },
        observations: [material({ name: '虚空胡椒', absSec: 2, amountText: null })],
      },
      description: { meta: DESC_META, lines: [{ name: '虚空胡椒', amountText: '適量', group: null }] },
    });
    const row = out.materials[0];
    expect(row.status).toBe('quantity_missing');
    expect(row.selectedAmountText).toBeNull();
    expect(row.flags).toContain('fill_from_description_available');
    expect(row.candidates[1]).toEqual({ amountText: '適量', source: 'description' });
  });

  it('drops malformed rows, caps large input, and reports coverage gaps', () => {
    const observations: VideoObservation[] = [
      material({ name: '', absSec: 1 }),
      material({ name: 'x'.repeat(201), absSec: 1 }),
      material({ name: '壊れた', absSec: Number.NaN }),
      material({ name: '遅すぎ', absSec: 50, amountText: '1' }),
      { ...material({ name: '証拠', absSec: 1 }), evidence: 'lipread' as 'audio' },
      material({ name: '残る', absSec: 3, amountText: '1g' }),
    ];
    for (let i = 0; i < 2000; i += 1) observations.push(material({ name: `余${i}`, absSec: 1, amountText: '1' }));
    const lines = Array.from({ length: 501 }, (_, i) => ({ name: `文${i}`, amountText: '1', group: null }));
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 4], [6, 8]], failed: [[8, 9]], durationSec: 10 },
        observations,
      },
      description: { meta: DESC_META, lines },
    });
    expect(out.warnings).toEqual(
      expect.arrayContaining(['invalid_observation', 'input_truncated', 'video_incomplete']),
    );
    expect(out.materials.some((row) => row.name === '遅すぎ' || row.name === '壊れた' || row.name === '')).toBe(false);
    expect(out.materials.some((row) => row.name === '余1998')).toBe(true);
    expect(out.materials.some((row) => row.name === '余1999')).toBe(false);
    expect(out.materials.filter((row) => row.name.startsWith('文'))).toHaveLength(500);
    expect(out.coverage.unprocessed).toEqual([
      [4, 6],
      [8, 10],
    ]);
    expect(out.coverage.failed).toEqual([[8, 9]]);
    expect(out.coverage.complete).toBe(false);
  });

  it('copies provenance unchanged, is idempotent, and orders steps with nulls last', () => {
    const input: ReconcileInput = {
      video: {
        meta: { ...VIDEO_META },
        coverage: { processed: [[0, 15]], failed: [[1, 2]], durationSec: 15 },
        observations: [
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '煮立てる',
            absSec: 12,
            evidence: 'audio',
            clipId: 'c1',
            clipStartSec: 0,
            clipEndSec: 16,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '煮立てる',
            absSec: 14,
            evidence: 'onscreen',
            clipId: 'c2',
            clipStartSec: 8,
            clipEndSec: 20,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '味見する',
            absSec: null,
            evidence: 'audio',
            clipId: 'c1',
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '冷ます',
            absSec: 3,
            evidence: 'both',
            clipId: 'c1',
            provenance: 'in_process',
          },
          material({ name: '星塩', absSec: 2, amountText: '800〜900g' }),
        ],
      },
      description: { meta: { ...DESC_META }, lines: [] },
    };
    const once = reconcileDraft(input);
    const twice = reconcileDraft(input);
    expect(twice).toEqual(once);
    expect(once.provenance).toEqual({ video: VIDEO_META, description: DESC_META });
    expect(once.steps.map((step) => [step.text, step.absSec, step.timeLabel])).toEqual([
      ['冷ます', 3, '目安'],
      ['煮立てる', 12, '目安'],
      ['味見する', null, '目安'],
    ]);
    expect(once.materials[0].selectedAmountText).toBe('800〜900g');
    expect(once.coverage.complete).toBe(false);
    expect(once.coverage.unprocessed).toEqual([[1, 2]]);
    expect(once.warnings).toContain('video_incomplete');
    expect(once.steps[1].provenance).toBe('in_process');
    expect(once.steps[1].sources.map((source) => source.clipId)).toEqual(['c1', 'c2']);
    expect(reconcileDraft(null)).toMatchObject({
      materials: [],
      steps: [],
      warnings: ['video_absent', 'description_absent'],
    });
  });

  it('dedups materials only inside an overlap of two different clips', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 40]], failed: [], durationSec: 40 },
        observations: [
          material({ name: '繰塩', absSec: 0, amountText: 'ひとつまみ', clipId: 'take', clipStartSec: 0, clipEndSec: 12 }),
          material({ name: '繰塩', absSec: 4, amountText: 'ひとつまみ', clipId: 'take', clipStartSec: 0, clipEndSec: 12 }),
          material({ name: '繰塩', absSec: 8, amountText: 'ひとつまみ', clipId: 'take', clipStartSec: 0, clipEndSec: 12 }),
          material({
            name: '継塩',
            absSec: 9,
            amountText: '2g',
            evidence: 'audio',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 12,
          }),
          material({
            name: '継塩',
            absSec: 11,
            amountText: '2g',
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 8,
            clipEndSec: 18,
          }),
          material({
            name: '継塩',
            absSec: 30,
            amountText: '2g',
            clipId: 'later',
            clipStartSec: 24,
            clipEndSec: 36,
          }),
          material({ name: '鎖塩', absSec: 9, amountText: '3g', clipId: 'a', clipStartSec: 0, clipEndSec: 10 }),
          material({ name: '鎖塩', absSec: 12, amountText: '3g', clipId: 'b', clipStartSec: 6, clipEndSec: 20 }),
          material({ name: '鎖塩', absSec: 15, amountText: '3g', clipId: 'c', clipStartSec: 14, clipEndSec: 30 }),
        ],
      },
    });
    const byName = Object.fromEntries(out.materials.map((row) => [row.name, row]));
    expect(byName['繰塩'].candidates).toHaveLength(3);
    expect(byName['繰塩'].candidates.map((row) => row.absSec)).toEqual([0, 4, 8]);
    expect(byName['継塩'].candidates).toHaveLength(2);
    expect(byName['継塩'].candidates[0]).toMatchObject({ absSec: 9, evidence: 'both', amountText: '2g' });
    expect(byName['継塩'].candidates[1].absSec).toBe(30);
    expect(byName['鎖塩'].candidates.map((row) => row.absSec)).toEqual([9, 15]);
  });

  it('never auto-selects an amount that comes only from a summary card', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 20]], failed: [], durationSec: 20 },
        observations: [
          material({ name: 'カード塩', absSec: 3, amountText: null, clipId: 'live' }),
          material({
            name: 'カード塩',
            absSec: 4,
            amountText: '大さじ1',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({ name: '工程塩', absSec: 6, amountText: '小さじ1', clipId: 'live' }),
          material({
            name: '工程塩',
            absSec: 7,
            amountText: '大さじ9',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
        ],
      },
    });
    const byName = Object.fromEntries(out.materials.map((row) => [row.name, row]));
    expect(byName['カード塩'].selectedAmountText).toBeNull();
    expect(byName['カード塩'].status).toBe('quantity_missing');
    expect(byName['カード塩'].flags).toContain('from_summary_card');
    expect(byName['カード塩'].candidates.map((row) => row.provenance)).toEqual(['in_process', 'summary_card']);
    expect(byName['カード塩'].candidates[1].amountText).toBe('大さじ1');
    expect(byName['工程塩'].status).toBe('quantity_conflict');
    expect(byName['工程塩'].selectedAmountText).toBeNull();
    expect(byName['工程塩'].candidates.map((row) => [row.provenance, row.amountText])).toEqual([
      ['in_process', '小さじ1'],
      ['summary_card', '大さじ9'],
    ]);
    expect(out.warnings).toContain('quantity_conflicts');
  });

  it('treats every non-null amount source as a conflict and never selects a summary card', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 40]], failed: [], durationSec: 40 },
        observations: [
          material({ name: '対立粉', absSec: 1, amountText: '10g', clipId: 'live' }),
          material({
            name: '対立粉',
            absSec: 2,
            amountText: '20g',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({
            name: '札のみ',
            absSec: 3,
            amountText: '20g',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({ name: '同意粉', absSec: 4, amountText: '10g', clipId: 'live' }),
          material({
            name: '同意粉',
            absSec: 5,
            amountText: '10g',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({ name: '空工程', absSec: 6, amountText: null, clipId: 'live' }),
          material({
            name: '空工程',
            absSec: 7,
            amountText: '20g',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({ name: '説明対立', absSec: 8, amountText: '10g', clipId: 'live' }),
          material({ name: 'グループA', absSec: 9, amountText: '10g', group: '煮', clipId: 'live' }),
          material({
            name: 'グループA',
            absSec: 10,
            amountText: '20g',
            group: '焼',
            provenance: 'summary_card',
            evidence: 'onscreen',
            clipId: 'card',
          }),
          material({ name: '小麦粉', absSec: 11, amountText: '10g', clipId: 'live' }),
          material({ name: '薄力粉', absSec: 12, amountText: '20g', clipId: 'live' }),
        ],
      },
      description: {
        meta: DESC_META,
        lines: [{ name: '説明対立', amountText: '30g', group: null }],
      },
    });
    const byName = Object.fromEntries(out.materials.map((row) => [`${row.name}|${row.group ?? ''}`, row]));
    expect(byName['対立粉|'].status).toBe('quantity_conflict');
    expect(byName['対立粉|'].selectedAmountText).toBeNull();
    expect(byName['札のみ|'].selectedAmountText).toBeNull();
    expect(byName['札のみ|'].flags).toContain('from_summary_card');
    expect(byName['札のみ|'].candidates[0].amountText).toBe('20g');
    expect(byName['同意粉|'].selectedAmountText).toBe('10g');
    expect(byName['同意粉|'].status).not.toBe('quantity_conflict');
    expect(byName['空工程|'].selectedAmountText).toBeNull();
    expect(byName['空工程|'].status).toBe('quantity_missing');
    expect(byName['説明対立|'].status).toBe('quantity_conflict');
    expect(byName['説明対立|'].selectedAmountText).toBeNull();
    expect(byName['グループA|煮'].selectedAmountText).toBe('10g');
    expect(byName['グループA|焼'].selectedAmountText).toBeNull();
    expect(byName['グループA|焼'].status).not.toBe('quantity_conflict');
    expect(byName['小麦粉|'].selectedAmountText).toBeNull();
    expect(byName['薄力粉|'].selectedAmountText).toBeNull();
    expect(out.warnings).toContain('quantity_conflicts');
  });

  it('dedups steps on exact trimmed text only inside a clip overlap and keeps provenance', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 40]], failed: [], durationSec: 40 },
        observations: [
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '切る',
            absSec: 0,
            evidence: 'audio',
            clipId: 'take',
            clipStartSec: 0,
            clipEndSec: 12,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '切る',
            absSec: 4,
            evidence: 'audio',
            clipId: 'take',
            clipStartSec: 0,
            clipEndSec: 12,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '切る',
            absSec: 8,
            evidence: 'onscreen',
            clipId: 'take',
            clipStartSec: 0,
            clipEndSec: 12,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: ' 混ぜる ',
            absSec: 9,
            evidence: 'audio',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 12,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '混ぜる',
            absSec: 11,
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 8,
            clipEndSec: 18,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '混ぜる',
            absSec: 30,
            evidence: 'audio',
            clipId: 'later',
            clipStartSec: 24,
            clipEndSec: 36,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '味 を見る',
            absSec: 10,
            evidence: 'audio',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 16,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '味を見る',
            absSec: 10,
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 0,
            clipEndSec: 16,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: 'ＭＩＸ',
            absSec: 11,
            evidence: 'audio',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 16,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: 'MIX',
            absSec: 11,
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 0,
            clipEndSec: 16,
            provenance: 'in_process',
          },
          {
            kind: 'step',
            amountText: null,
            group: null,
            text: '盛る',
            absSec: 18,
            evidence: 'onscreen',
            clipId: 'card',
            clipStartSec: 16,
            clipEndSec: 22,
            provenance: 'summary_card',
          },
        ],
      },
    });
    const cut = out.steps.filter((step) => step.text === '切る');
    expect(cut.map((step) => step.absSec)).toEqual([0, 4, 8]);
    const mix = out.steps.filter((step) => step.text.trim() === '混ぜる');
    expect(mix.map((step) => step.absSec)).toEqual([9, 30]);
    expect(mix[0].text).toBe(' 混ぜる ');
    expect(mix[0].sources.map((source) => [source.clipId, source.absSec, source.provenance])).toEqual([
      ['left', 9, 'in_process'],
      ['right', 11, 'in_process'],
    ]);
    expect(out.steps.filter((step) => step.text === '味 を見る' || step.text === '味を見る')).toHaveLength(2);
    expect(out.steps.filter((step) => step.text === 'ＭＩＸ' || step.text === 'MIX')).toHaveLength(2);
    const plated = out.steps.find((step) => step.text === '盛る');
    expect(plated).toMatchObject({
      clipId: 'card',
      absSec: 18,
      provenance: 'summary_card',
      flags: ['from_summary_card'],
    });
    expect(plated?.sources).toEqual([{ clipId: 'card', absSec: 18, provenance: 'summary_card' }]);
  });

  it('aliases only an explicit allowlist and never merges the rows', () => {
    const out = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 20]], failed: [], durationSec: 20 },
        observations: [
          material({ name: '頬肉', absSec: 1, amountText: '100g' }),
          material({ name: '牛頬肉', absSec: 2, amountText: '100g' }),
          material({ name: '水（ソース）', absSec: 3, amountText: '50cc' }),
          material({ name: '水', absSec: 4, amountText: '50cc' }),
          material({ name: '小麦粉', absSec: 5, amountText: '大さじ1' }),
          material({ name: '薄力粉', absSec: 6, amountText: '大さじ4' }),
        ],
      },
    });
    const byName = Object.fromEntries(out.materials.map((row) => [row.name, row]));
    expect(out.materials.map((row) => row.name)).toEqual(['頬肉', '牛頬肉', '水（ソース）', '水', '小麦粉', '薄力粉']);
    for (const name of ['頬肉', '牛頬肉', '水（ソース）', '水']) {
      expect(byName[name].aliasOf).toBeUndefined();
      expect(byName[name].status).toBe('video_only');
      expect(byName[name].selectedAmountText).toBe(name.startsWith('水') ? '50cc' : '100g');
    }
    expect(byName['小麦粉'].status).toBe('alias_candidate');
    expect(byName['薄力粉'].status).toBe('alias_candidate');
    expect(byName['小麦粉'].aliasOf).toEqual(['薄力粉']);
    expect(byName['薄力粉'].aliasOf).toEqual(['小麦粉']);
    expect(byName['小麦粉'].selectedAmountText).toBeNull();
    expect(byName['薄力粉'].selectedAmountText).toBeNull();
    expect(out.warnings).toContain('aliases_present');
    expect(out.warnings).toContain('quantity_conflicts');
  });

  it('keeps coverage incomplete while any failed range still meets the video', () => {
    const hole = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 60]], failed: [[30, 40]], durationSec: 60 },
        observations: [],
      },
    });
    expect(hole.coverage.complete).toBe(false);
    expect(hole.warnings).toContain('video_incomplete');
    expect(hole.coverage.unprocessed).toEqual([[30, 40]]);

    const covered = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 60]], failed: [[0, 60]], durationSec: 60 },
        observations: [],
      },
    });
    expect(covered.coverage.complete).toBe(false);
    expect(covered.coverage.unprocessed).toEqual([[0, 60]]);
    expect(covered.warnings).toContain('video_incomplete');

    const zero = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 60]], failed: [[10, 10]], durationSec: 60 },
        observations: [],
      },
    });
    expect(zero.coverage.complete).toBe(true);
    expect(zero.coverage.failed).toEqual([]);
    expect(zero.coverage.unprocessed).toEqual([]);
    expect(zero.warnings).not.toContain('video_incomplete');
    expect(zero.warnings).not.toContain('invalid_coverage');

    const outside = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 60]], failed: [[60, 90]], durationSec: 60 },
        observations: [],
      },
    });
    expect(outside.coverage.complete).toBe(true);
    expect(outside.coverage.failed).toEqual([[60, 90]]);
    expect(outside.coverage.unprocessed).toEqual([]);
    expect(outside.warnings).not.toContain('video_incomplete');

    const malformed = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 60]], failed: ['bad'], durationSec: 60 },
        observations: [],
      },
    });
    expect(malformed.warnings).toContain('invalid_coverage');
    expect(malformed.coverage.complete).toBe(true);
    expect(malformed.warnings).not.toContain('video_incomplete');
  });

  it('rejects malformed limits, meta, and coverage without throwing or inventing provenance', () => {
    const out = reconcileDraft({
      video: {
        meta: null as unknown as SourceMeta,
        coverage: {
          processed: [[Number.NaN, 1], [0, Number.POSITIVE_INFINITY], 'bad'],
          failed: [true],
          durationSec: Number.NaN,
        },
        observations: [material({ name: '星塩', absSec: 1, amountText: '1g' })],
      },
      description: {
        meta: { retrievedAt: 5, expiresAt: false } as unknown as SourceMeta,
        lines: [{ name: '星塩', amountText: '1g', group: null }],
      },
      limits: {
        maxObservations: Number.NaN,
        maxLines: Number.POSITIVE_INFINITY,
        dedupSec: true as unknown as number,
        timeToleranceSec: false as unknown as number,
        aliasPairs: [[1, 2], ['', '水'], ['小麦粉', '薄力粉'], 'nope'] as unknown as ReadonlyArray<
          readonly [string, string]
        >,
      },
    } as ReconcileInput);
    expect(out.warnings).toEqual(
      expect.arrayContaining(['invalid_option', 'invalid_meta', 'invalid_coverage']),
    );
    expect(out.provenance).toEqual({});
    expect(out.materials.map((row) => row.name)).toEqual(['星塩']);
    expect(out.coverage.processed).toEqual([]);
    expect(out.coverage.complete).toBe(false);
    expect(out.materials[0].selectedAmountText).toBe('1g');
    expect(out.warnings).not.toContain('aliases_present');
  });

  it('omits unparseable meta and copies expired, inverted, and null expiry unchanged', () => {
    const retrieved = '2020-01-15T08:30:00.000Z';
    const alreadyExpired = '2020-02-01T00:00:00.000Z';
    const bad = reconcileDraft({
      video: {
        meta: { retrievedAt: 'not-a-date', expiresAt: 'garbage' } as unknown as SourceMeta,
        coverage: { processed: [[0, 10]], failed: [], durationSec: 10 },
        observations: [],
      },
    });
    expect(bad.warnings).toContain('invalid_meta');
    expect(bad.provenance.video).toBeUndefined();
    expect(bad.provenance).toEqual({});

    const expired = reconcileDraft({
      description: {
        meta: { retrievedAt: retrieved, expiresAt: alreadyExpired },
        lines: [],
      },
    });
    expect(expired.provenance.description).toEqual({
      retrievedAt: retrieved,
      expiresAt: alreadyExpired,
    });
    expect(expired.warnings).not.toContain('invalid_meta');
    expect(expired.warnings).not.toContain('expiry_before_retrieved');

    const inverted = reconcileDraft({
      video: {
        meta: { retrievedAt: retrieved, expiresAt: '2019-12-31T23:59:59.000Z' },
        coverage: { processed: [[0, 10]], failed: [], durationSec: 10 },
        observations: [],
      },
      description: {
        meta: { retrievedAt: retrieved, expiresAt: null },
        lines: [],
      },
    });
    expect(inverted.provenance.video).toEqual({
      retrievedAt: retrieved,
      expiresAt: '2019-12-31T23:59:59.000Z',
    });
    expect(inverted.provenance.description).toEqual({ retrievedAt: retrieved, expiresAt: null });
    expect(inverted.warnings).toContain('expiry_before_retrieved');
    expect(inverted.warnings).not.toContain('invalid_meta');
  });

  it('uses timeToleranceSec for the timestamp ceiling and dedupSec only for overlap', () => {
    const tight = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 10]], failed: [], durationSec: 10 },
        observations: [
          material({ name: '端塩', absSec: 11, amountText: '1g', clipId: 'a', clipStartSec: 0, clipEndSec: 12 }),
          material({
            name: '窓塩',
            absSec: 2,
            amountText: '2g',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 10,
          }),
          material({
            name: '窓塩',
            absSec: 9,
            amountText: '2g',
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 8,
            clipEndSec: 20,
          }),
        ],
      },
      limits: { dedupSec: 30, timeToleranceSec: 0 },
    });
    expect(tight.warnings).toContain('invalid_observation');
    expect(tight.materials.map((row) => row.name)).toEqual(['窓塩']);
    expect(tight.materials[0].candidates).toHaveLength(1);

    const looseTime = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 10]], failed: [], durationSec: 10 },
        observations: [
          material({ name: '端塩', absSec: 20, amountText: '1g' }),
          material({
            name: '窓塩',
            absSec: 2,
            amountText: '2g',
            clipId: 'left',
            clipStartSec: 0,
            clipEndSec: 10,
          }),
          material({
            name: '窓塩',
            absSec: 9,
            amountText: '2g',
            evidence: 'onscreen',
            clipId: 'right',
            clipStartSec: 8,
            clipEndSec: 20,
          }),
        ],
      },
      limits: { dedupSec: 1, timeToleranceSec: 30 },
    });
    const byName = Object.fromEntries(looseTime.materials.map((row) => [row.name, row]));
    expect(byName['端塩'].selectedAmountText).toBe('1g');
    expect(byName['窓塩'].candidates).toHaveLength(2);
    expect(looseTime.warnings).not.toContain('invalid_option');
  });

  it('caps accepted rows and stops scanning after four times the cap', () => {
    const kept = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 5]], failed: [], durationSec: 5 },
        observations: [
          material({ name: '一', absSec: 1, amountText: '1' }),
          material({ name: '二', absSec: 1, amountText: '1' }),
          material({ name: '三', absSec: 1, amountText: '1' }),
        ],
      },
      limits: { maxObservations: 1 },
    });
    expect(kept.materials.map((row) => row.name)).toEqual(['一']);
    expect(kept.warnings).toContain('input_truncated');

    const observations: VideoObservation[] = [
      material({ name: '', absSec: 1 }),
      material({ name: '', absSec: 1 }),
      material({ name: '', absSec: 1 }),
      material({ name: '', absSec: 1 }),
      material({ name: '届かない', absSec: 1, amountText: '1' }),
    ];
    const scanned = reconcileDraft({
      video: {
        meta: VIDEO_META,
        coverage: { processed: [[0, 5]], failed: [], durationSec: 5 },
        observations,
      },
      limits: { maxObservations: 1 },
    });
    expect(scanned.materials.map((row) => row.name)).toEqual([]);
    expect(scanned.warnings).toContain('input_truncated');
    expect(scanned.warnings).toContain('invalid_observation');
  });
});
