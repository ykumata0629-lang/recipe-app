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
          material({ name: '「味の素KK」コンソメ 固形タイプ', absSec: 3, amountText: '1個' }),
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
    expect(byName['コンソメ'].aliasOf).toContain('「味の素KK」コンソメ 固形タイプ');
    expect(byName['「味の素KK」コンソメ 固形タイプ'].status).toBe('alias_candidate');
    expect(byName['月光塩'].aliasOf).toEqual(['粗月光塩']);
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
          material({ name: '星油', absSec: 10, amountText: '大さじ1', evidence: 'audio', clipId: 'c1' }),
          material({ name: '星油', absSec: 14, amountText: '大さじ1', evidence: 'onscreen', clipId: 'c2' }),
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
    expect(out.materials.some((row) => row.name === '余1993')).toBe(true);
    expect(out.materials.some((row) => row.name === '余1994')).toBe(false);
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
    expect(once.coverage.complete).toBe(true);
    expect(reconcileDraft(null)).toMatchObject({
      materials: [],
      steps: [],
      warnings: ['video_absent', 'description_absent'],
    });
  });
});
