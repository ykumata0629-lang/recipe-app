// 架空データ。実在の動画・レシピではない
import { reconcileDraft } from '@/src/shared/reconcile/reconcile';
import type { ReconcileDraft, ReconcileInput } from '@/src/shared/reconcile/types';

/** Fixed clocks. Nothing here reads the current time. */
export const VIDEO_DRAFT_DEMO_RETRIEVED_AT = '2026-01-01T00:00:00.000Z';
/** Far-future expiry so a fixed review clock still treats this source as fresh. */
export const VIDEO_DRAFT_DEMO_VIDEO_EXPIRES_AT = '2099-01-01T00:00:00.000Z';
export const VIDEO_DRAFT_DEMO_DESCRIPTION_EXPIRES_AT = '2035-06-01T00:00:00.000Z';

const RETRIEVED = VIDEO_DRAFT_DEMO_RETRIEVED_AT;

/**
 * Fictional "星空シチュー". Observations are built so reconcile yields:
 * a quantity conflict, a summary-card-only amount, the 小麦粉/薄力粉 alias pair,
 * a missing in-process quantity with a description fill, water repeated in two groups,
 * and partial coverage that includes a failed range.
 */
export function videoDraftDemoInput(): ReconcileInput {
  return {
    video: {
      meta: { retrievedAt: RETRIEVED, expiresAt: VIDEO_DRAFT_DEMO_VIDEO_EXPIRES_AT },
      coverage: {
        durationSec: 600,
        processed: [[0, 300]],
        failed: [[300, 420]],
      },
      observations: [
        {
          kind: 'material',
          name: '架空みりん',
          amountText: '大さじ1',
          group: '調味料',
          absSec: 314,
          evidence: 'onscreen',
          clipId: 'clip-mirin',
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '架空バター',
          amountText: '20g',
          group: null,
          absSec: 40,
          evidence: 'onscreen',
          clipId: 'clip-card-butter',
          provenance: 'summary_card',
        },
        {
          kind: 'material',
          name: '小麦粉',
          amountText: '100g',
          group: '生地',
          absSec: 70,
          evidence: 'audio',
          clipId: 'clip-flour',
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '薄力粉',
          amountText: '100g',
          group: '生地',
          absSec: 88,
          evidence: 'onscreen',
          clipId: 'clip-cake-flour',
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '架空牛乳',
          amountText: null,
          group: '液体',
          absSec: 120,
          evidence: 'audio',
          clipId: 'clip-milk',
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '水',
          amountText: '100ml',
          group: '生地',
          absSec: 150,
          evidence: 'onscreen',
          clipId: 'clip-water-dough',
          provenance: 'in_process',
        },
        {
          kind: 'material',
          name: '水',
          amountText: '50ml',
          group: 'つゆ',
          absSec: 180,
          evidence: 'onscreen',
          clipId: 'clip-water-soup',
          provenance: 'in_process',
        },
        {
          kind: 'step',
          text: '架空の鍋で小麦粉が溶けるまで混ぜる',
          amountText: null,
          group: null,
          absSec: 200,
          evidence: 'audio',
          clipId: 'clip-step-mix',
          provenance: 'in_process',
        },
      ],
    },
    description: {
      meta: { retrievedAt: RETRIEVED, expiresAt: VIDEO_DRAFT_DEMO_DESCRIPTION_EXPIRES_AT },
      lines: [
        { name: '架空みりん', amountText: '大さじ2', group: '調味料' },
        { name: '架空牛乳', amountText: '200ml', group: '液体' },
        { name: '架空胡椒', amountText: '少々', group: null },
      ],
    },
  };
}

export function videoDraftDemo(): ReconcileDraft {
  return reconcileDraft(videoDraftDemoInput());
}
