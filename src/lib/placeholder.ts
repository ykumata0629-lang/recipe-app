import { PLACEHOLDER_EMOJIS, PLACEHOLDER_PALETTE } from '@/constants/theme';

function hashId(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

export function placeholderColorForId(id: string): string {
  return PLACEHOLDER_PALETTE[hashId(id) % PLACEHOLDER_PALETTE.length];
}

export function placeholderEmojiForId(id: string): string {
  return PLACEHOLDER_EMOJIS[hashId(id) % PLACEHOLDER_EMOJIS.length];
}

export function titleInitial(title: string): string {
  const t = title.trim();
  return t ? t.charAt(0) : '🍽';
}
