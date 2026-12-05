import { newId } from '@/src/lib/id';
import { VIDEO_ID_PATTERN } from '@/src/shared/youtube/constants';

const PAD = '0123456789abcdef';

/** 11-character id that matches the existing video-id column. Not a YouTube id. */
export function newImageBatchId(seed?: string): string {
  const generated = seed ?? newId();
  const raw = (typeof generated === 'string' ? generated : '').replace(/[^A-Za-z0-9_-]/g, '');
  let out = raw;
  let index = 0;
  while (out.length < 11) {
    out += PAD[index % PAD.length];
    index += 1;
  }
  const id = out.slice(0, 11);
  if (!VIDEO_ID_PATTERN.test(id)) return 'imgbatch001';
  return id;
}
