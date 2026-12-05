/** One search-param slot. Arrays are rejected; only a single string is accepted. */
export type EditRouteParamValue = string | string[] | undefined | null;

export type EditRouteParamsRaw = {
  id?: EditRouteParamValue;
  draftId?: EditRouteParamValue;
  videoDraftId?: EditRouteParamValue;
  imageDraftId?: EditRouteParamValue;
  chatDraftId?: EditRouteParamValue;
};

export type ParsedEditRoute =
  | {
      ok: true;
      kind: 'manual' | 'youtube_import' | 'video_draft' | 'image_draft' | 'chat_draft';
      id?: string;
      draftId?: string;
      videoDraftId?: string;
      imageDraftId?: string;
      chatDraftId?: string;
    }
  | { ok: false; reason: 'ambiguous_params' | 'malformed_params' };

const KEYS = ['id', 'draftId', 'videoDraftId', 'imageDraftId', 'chatDraftId'] as const;

type Slot = { key: (typeof KEYS)[number]; value: string };

function readSlot(
  raw: Record<string, unknown>,
  key: (typeof KEYS)[number],
): { ok: true; value: string | null } | { ok: false } {
  if (!Object.prototype.hasOwnProperty.call(raw, key)) return { ok: true, value: null };
  const value = raw[key];
  if (value == null) return { ok: true, value: null };
  if (typeof value !== 'string') return { ok: false };
  const trimmed = value.trim();
  if (trimmed === '') return { ok: false };
  return { ok: true, value: trimmed };
}

/**
 * Classify the recipe edit route.
 * Exactly one of id / draftId / videoDraftId / imageDraftId / chatDraftId, or none (manual create).
 * A chat draft carries its recipe id inside the in-memory draft, not in the route.
 * More than one is ambiguous. Arrays and blank strings are malformed.
 */
export function parseEditRouteParams(raw: EditRouteParamsRaw | Record<string, unknown>): ParsedEditRoute {
  const record = raw as Record<string, unknown>;
  const present: Slot[] = [];
  for (const key of KEYS) {
    const slot = readSlot(record, key);
    if (!slot.ok) return { ok: false, reason: 'malformed_params' };
    if (slot.value != null) present.push({ key, value: slot.value });
  }
  if (present.length > 1) return { ok: false, reason: 'ambiguous_params' };
  if (present.length === 0) return { ok: true, kind: 'manual' };
  const only = present[0]!;
  if (only.key === 'id') return { ok: true, kind: 'manual', id: only.value };
  if (only.key === 'draftId') return { ok: true, kind: 'youtube_import', draftId: only.value };
  if (only.key === 'chatDraftId') return { ok: true, kind: 'chat_draft', chatDraftId: only.value };
  if (only.key === 'imageDraftId') return { ok: true, kind: 'image_draft', imageDraftId: only.value };
  return { ok: true, kind: 'video_draft', videoDraftId: only.value };
}
