import type { FieldOrigin } from '@/src/shared/youtube/derivedFields';
import { stickyOrigin } from '@/src/shared/youtube/derivedFields';

/**
 * Typing does not change who supplied a value.
 * - 'user' is kept only when it was already 'user' (entered before a YouTube import).
 * - On a recipe that still has YouTube data (apiSourced), any value without an
 *   established 'user' origin is 'api' — including a value that was cleared and
 *   retyped, in the same edit or after save/reopen.
 * - Clearing a field on an API-sourced recipe leaves an 'api' marker, never 'user'.
 */
export function originAfterEdit(
  current: FieldOrigin,
  hasValue: boolean,
  apiSourced = false,
): FieldOrigin {
  return stickyOrigin(current, hasValue, apiSourced);
}
