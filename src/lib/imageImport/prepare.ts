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

type KnownDims = { width: number; height: number };

function positiveDim(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  return value;
}

/** Prefer the manipulator's post-EXIF size. Fall back to the picker only when it is positive. */
function dimsFrom(result: ManipulateResult, page: PageSource): KnownDims | null {
  const width = positiveDim(result.width) ?? positiveDim(page.width);
  const height = positiveDim(result.height) ?? positiveDim(page.height);
  if (width == null || height == null) return null;
  return { width, height };
}

type RenderedPage = {
  image: ImageJpegPayload;
  uri: string;
  size: number;
  dims: KnownDims | null;
};

/**
 * Bake EXIF with one pass that does not resize, then resize from that size.
 * A later step is used only when the long side is still over the step.
 */
async function renderPageAtStep(
  page: PageSource,
  step: (typeof COMPRESSION_STEPS)[number],
  known: KnownDims | null,
  deps: PrepareDeps,
): Promise<RenderedPage> {
  const options = { compress: step.quality, format: 'jpeg' as const, base64: true as const };
  const pack = (result: ManipulateResult, dims: KnownDims | null): RenderedPage => {
    const data = typeof result.base64 === 'string' ? result.base64 : '';
    return {
      image: { mimeType: 'image/jpeg', data },
      uri: result.uri ?? '',
      size: decodedBase64Bytes(data),
      dims,
    };
  };
  if (!known) {
    const baked = await deps.manipulate(page.uri, [], options);
    const dims = dimsFrom(baked, page);
    const resize = dims ? resizeForLongSide(dims.width, dims.height, step.longSide) : null;
    if (!resize) return pack(baked, dims);
    await deleteAll(baked.uri ? [baked.uri] : [], deps.deleteFile);
    const resized = await deps.manipulate(page.uri, [resize], options);
    return pack(resized, dims);
  }
  const resize = resizeForLongSide(known.width, known.height, step.longSide);
  const actions: Action[] = resize ? [resize] : [];
  const result = await deps.manipulate(page.uri, actions, options);
  return pack(result, known);
}

/**
 * Downscale every page to the first compression step that fits the budget.
 * Does not upscale. HEIC and other inputs become JPEG through the manipulator.
 * A throw retries that page at the next smaller step before the batch fails.
 * Earlier attempt files are deleted before the next step.
 */
export async function preparePageImages(pages: readonly PageSource[], deps: PrepareDeps): Promise<PrepareResult> {
  if (pages.length === 0) return { ok: false, code: 'manipulate_failed' };
  const known: (KnownDims | null)[] = pages.map(() => null);
  let previousTemps: string[] = [];
  for (let stepIndex = 0; stepIndex < COMPRESSION_STEPS.length; stepIndex += 1) {
    const images: ImageJpegPayload[] = [];
    const temps: string[] = [];
    const sizes: number[] = [];
    let failed = false;
    for (let pageIndex = 0; pageIndex < pages.length; pageIndex += 1) {
      const page = pages[pageIndex]!;
      let rendered: RenderedPage | null = null;
      for (let tryIndex = stepIndex; tryIndex < COMPRESSION_STEPS.length; tryIndex += 1) {
        const step = COMPRESSION_STEPS[tryIndex]!;
        try {
          rendered = await renderPageAtStep(page, step, known[pageIndex] ?? null, deps);
          known[pageIndex] = rendered.dims;
          break;
        } catch {
          rendered = null;
        }
      }
      if (!rendered) {
        failed = true;
        break;
      }
      images.push(rendered.image);
      if (rendered.uri) temps.push(rendered.uri);
      sizes.push(rendered.size);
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
