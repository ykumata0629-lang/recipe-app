import { manipulateAsync, SaveFormat, type Action } from 'expo-image-manipulator';

import { COMPRESSION_STEPS, decodedBase64Bytes, exceedsBudget, resizeForLongSide } from './budget';
import type { ImageJpegPayload } from './types';

export type PageSource = {
  uri: string;
  width: number;
  height: number;
};

export type ManipulateResult = {
  uri: string;
  base64?: string;
  width?: number;
  height?: number;
};

export type ManipulateFn = (
  uri: string,
  actions: Action[],
  options: { compress: number; format: 'jpeg'; base64: true },
) => Promise<ManipulateResult>;

export type PrepareDeps = {
  manipulate: ManipulateFn;
  /** Deletes a temp file from an earlier compression attempt. */
  deleteFile?: (uri: string) => Promise<void>;
};

export type PrepareResult =
  | { ok: true; images: ImageJpegPayload[]; tempUris: string[] }
  | { ok: false; code: 'over_budget' | 'manipulate_failed' };

async function deleteAll(uris: string[], deleteFile: PrepareDeps['deleteFile']): Promise<void> {
  if (!deleteFile) return;
  for (const uri of uris) {
    if (!uri) continue;
    try {
      await deleteFile(uri);
    } catch {
      // A missing temp file is fine. Do not log the path.
    }
  }
}

/**
 * Downscale every page to the first compression step that fits the budget.
 * Does not upscale. HEIC and other inputs become JPEG through the manipulator.
 * Earlier attempt files are deleted before the next step.
 */
export async function preparePageImages(pages: readonly PageSource[], deps: PrepareDeps): Promise<PrepareResult> {
  if (pages.length === 0) return { ok: false, code: 'manipulate_failed' };
  let previousTemps: string[] = [];
  for (const step of COMPRESSION_STEPS) {
    const images: ImageJpegPayload[] = [];
    const temps: string[] = [];
    const sizes: number[] = [];
    let failed = false;
    for (const page of pages) {
      const resize = resizeForLongSide(page.width, page.height, step.longSide);
      const actions: Action[] = resize ? [resize] : [];
      let result: ManipulateResult;
      try {
        result = await deps.manipulate(page.uri, actions, {
          compress: step.quality,
          format: 'jpeg',
          base64: true,
        });
      } catch {
        failed = true;
        break;
      }
      if (result.uri) temps.push(result.uri);
      const data = typeof result.base64 === 'string' ? result.base64 : '';
      images.push({ mimeType: 'image/jpeg', data });
      sizes.push(decodedBase64Bytes(data));
    }
    await deleteAll(previousTemps, deps.deleteFile);
    if (failed) {
      await deleteAll(temps, deps.deleteFile);
      return { ok: false, code: 'manipulate_failed' };
    }
    previousTemps = temps;
    if (!exceedsBudget(sizes)) {
      return { ok: true, images, tempUris: temps };
    }
  }
  await deleteAll(previousTemps, deps.deleteFile);
  return { ok: false, code: 'over_budget' };
}

/** Production manipulator. Tests inject their own. */
export function expoPageManipulator(): ManipulateFn {
  return (uri, actions, options) =>
    manipulateAsync(uri, actions, {
      compress: options.compress,
      format: SaveFormat.JPEG,
      base64: true,
    });
}
