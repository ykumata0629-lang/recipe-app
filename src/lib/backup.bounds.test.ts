/**
 * @jest-environment node
 */
import {
  BACKUP_LIMITS,
  BackupFormatError,
  YOUTUBE_BACKUP_TITLE,
  hasApiDerivedContent,
  parseBackup,
  prepareRestoredRecipe,
  sanitizeApiDerivedRecipe,
  type BackupRecipeV1,
} from './backup';

const EXPORTED_AT = '2026-11-08T00:00:00.000Z';

function ingredient(recipeId: string) {
  return {
    id: `${recipeId}-ing`,
    recipe_id: recipeId,
    position: 0,
    name: '塩',
    quantity: 1,
    unit: 'g',
    note: '塩 1g',
    raw_text: '塩 1g',
  };
}

function manualV2(id = 'manual-1') {
  return {
    id,
    title: '手作り',
    description: '説明',
    servings: 1.5,
    servings_unknown: false,
    servings_origin: 'user' as const,
    source_url: 'https://example.com/curry',
    image_origin: 'user' as const,
    notes: 'メモ',
    total_minutes: 40,
    minutes_origin: 'user' as const,
    created_at: EXPORTED_AT,
    updated_at: EXPORTED_AT,
    deleted_at: null,
    ingredients: [ingredient(id)],
    steps: [{ id: `${id}-step`, recipe_id: id, position: 0, text: '炒める' }],
    tags: [{ id: `${id}-tag`, name: '和食' }],
    needsRefetch: false,
  };
}

function file(recipes: unknown[], version: 1 | 2 = 2) {
  return JSON.stringify({
    format: 'recipe-app-backup',
    version,
    exportedAt: EXPORTED_AT,
    recipes,
  });
}

describe('backup bounds', () => {
  it('rejects non-positive servings and non-integer minutes', () => {
    const badServings = manualV2();
    badServings.servings = 0;
    expect(() => parseBackup(file([badServings]))).toThrow(BackupFormatError);

    const negative = manualV2();
    negative.servings = -1;
    expect(() => parseBackup(file([negative]))).toThrow(BackupFormatError);

    const fractionalMinutes = manualV2();
    fractionalMinutes.total_minutes = 1.5;
    expect(() => parseBackup(file([fractionalMinutes]))).toThrow(BackupFormatError);

    const negativeMinutes = manualV2();
    negativeMinutes.total_minutes = -1;
    expect(() => parseBackup(file([negativeMinutes]))).toThrow(BackupFormatError);
  });

  it('accepts a long step and rejects list caps without echoing field text', () => {
    const longStep = manualV2();
    const stepText = '手順本文'.repeat(3000);
    longStep.steps = [{ id: 'step-1', recipe_id: longStep.id, position: 0, text: stepText }];
    longStep.notes = 'め'.repeat(20001);
    const parsed = parseBackup(file([longStep]));
    expect(parsed.version).toBe(2);
    if (parsed.version !== 2) return;
    expect(parsed.recipes[0]?.steps[0]?.text).toBe(stepText);
    expect(parsed.recipes[0]?.notes).toBe(longStep.notes);

    const secret = 'SECRET-INGREDIENT-NAME';
    const crowded = manualV2();
    crowded.ingredients = Array.from({ length: BACKUP_LIMITS.ingredients + 1 }, (_, index) => ({
      ...ingredient(crowded.id),
      id: `ing-${index}`,
      name: secret,
    }));
    expect(() => parseBackup(file([crowded]))).toThrow(BackupFormatError);
    try {
      parseBackup(file([crowded]));
    } catch (error) {
      expect(error).toBeInstanceOf(BackupFormatError);
      const message = (error as Error).message;
      expect(message).toContain('レシピ1の材料の件数');
      expect(message).toContain(String(BACKUP_LIMITS.ingredients));
      expect(message).not.toContain(secret);
    }

    const tooMany = `{"format":"recipe-app-backup","version":2,"exportedAt":"${EXPORTED_AT}","recipes":[${new Array(
      BACKUP_LIMITS.recipes + 1,
    )
      .fill('{}')
      .join(',')}]}`;
    expect(() => parseBackup(tooMany)).toThrow(BackupFormatError);
    try {
      parseBackup(tooMany);
    } catch (error) {
      expect(error).toBeInstanceOf(BackupFormatError);
      const message = (error as Error).message;
      expect(message).toContain('レシピの件数');
      expect(message).toContain(String(BACKUP_LIMITS.recipes));
      expect(message).not.toContain('{}');
    }
  });

  it('rejects deep nesting and a malicious shape without echoing content', () => {
    const secret = 'NEST-SECRET-xyz';
    let nested = JSON.stringify(secret);
    for (let i = 0; i < BACKUP_LIMITS.maxDepth + 4; i += 1) nested = `[${nested}]`;
    const deep = `{"format":"recipe-app-backup","version":2,"exportedAt":"${EXPORTED_AT}","recipes":${nested}}`;
    try {
      parseBackup(deep);
      throw new Error('deep file was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(BackupFormatError);
      const message = (error as Error).message;
      expect(message).toContain('入れ子が深すぎます');
      expect(message).not.toContain(secret);
    }

    const sneaky = { ...manualV2(), unexpected: secret };
    try {
      parseBackup(file([sneaky]));
      throw new Error('extra key was accepted');
    } catch (error) {
      expect(error).toBeInstanceOf(BackupFormatError);
      expect((error as Error).message).not.toContain(secret);
    }
  });

  it('rejects image_uri and api columns on version 2', () => {
    const recipe = { ...manualV2(), image_uri: 'file:///local/photo.jpg' };
    expect(() => parseBackup(file([recipe]))).toThrow(BackupFormatError);
    const withApi = { ...manualV2(), api_source: 'youtube' };
    expect(() => parseBackup(file([withApi]))).toThrow(BackupFormatError);
  });

  it('sanitizes a version 1 API recipe before it would be inserted', () => {
    const legacy: BackupRecipeV1 = {
      id: 'api-1',
      title: 'Edited API title',
      description: 'from the api',
      servings: 4,
      servings_unknown: false,
      servings_origin: 'api',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      image_uri: 'file:///local/api.jpg',
      image_origin: 'api',
      notes: 'keep me',
      total_minutes: 20,
      minutes_origin: 'api',
      api_source: 'youtube',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: 'Channel',
      api_fetched_at: '2026-11-01T00:00:00.000Z',
      api_expires_at: '2099-01-01T00:00:00.000Z',
      created_at: EXPORTED_AT,
      updated_at: EXPORTED_AT,
      deleted_at: null,
      ingredients: [ingredient('api-1')],
      steps: [{ id: 'api-1-step', recipe_id: 'api-1', position: 0, text: '混ぜる' }],
      tags: [{ id: 'tag-1', name: 'カレー' }],
    };
    const parsed = parseBackup(file([legacy], 1));
    expect(parsed.version).toBe(1);
    const prepared = prepareRestoredRecipe(1, parsed.recipes[0]);
    expect(prepared.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(prepared.title).not.toBe('Edited API title');
    expect(prepared.description).toBeNull();
    expect(prepared.ingredients).toEqual([]);
    expect(prepared.steps).toEqual([]);
    expect(prepared.notes).toBe('keep me');
    expect(prepared.needsRefetch).toBe(true);
    expect(prepared.servings_origin).toBeNull();
    expect(prepared.image_origin).toBeNull();
    expect(JSON.stringify(prepared)).not.toContain('api_source');
    expect(JSON.stringify(prepared)).not.toContain('2099');
    expect(JSON.stringify(prepared)).not.toContain('Channel');
  });

  it('keeps explicit user origins when sanitizing', () => {
    const sanitized = sanitizeApiDerivedRecipe({
      id: 'api-user',
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      notes: 'memo',
      created_at: EXPORTED_AT,
      updated_at: EXPORTED_AT,
      tags: [],
      servings: 3,
      servings_unknown: false,
      servings_origin: 'user',
      total_minutes: 15,
      minutes_origin: 'user',
      image_origin: 'user',
    });
    expect(sanitized.servings).toBe(3);
    expect(sanitized.servings_origin).toBe('user');
    expect(sanitized.total_minutes).toBe(15);
    expect(sanitized.minutes_origin).toBe('user');
    expect(sanitized.image_origin).toBe('user');
    expect(sanitized).not.toHaveProperty('image_uri');
  });

  it('sanitizes a version 2 needsRefetch row and keeps a needsRefetch false body', () => {
    const youtubeShaped = {
      ...manualV2('yt-2'),
      title: 'API title that must not survive',
      needsRefetch: true,
    };
    const prepared = prepareRestoredRecipe(2, youtubeShaped);
    expect(prepared.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(prepared.ingredients).toEqual([]);
    expect(prepared.needsRefetch).toBe(true);

    const kept = prepareRestoredRecipe(2, manualV2('kept'));
    expect(kept.ingredients).toEqual(manualV2('kept').ingredients);
    expect(kept.needsRefetch).toBe(false);
    expect(kept.title).toBe('手作り');
  });

  it('sanitizes a version 1 body relabeled gemini_video and a plain youtube row', () => {
    const relabeled: BackupRecipeV1 = {
      id: 'gem-1',
      title: '星空シチュー',
      description: '動画から起こした説明',
      servings: 2,
      servings_unknown: true,
      servings_origin: null,
      source_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      image_uri: null,
      image_origin: null,
      notes: 'メモ',
      total_minutes: null,
      minutes_origin: null,
      api_source: 'gemini_video',
      api_video_id: 'dQw4w9WgXcQ',
      api_channel_title: 'gemini-test',
      api_fetched_at: '2026-01-01T00:00:00.000Z',
      api_expires_at: null,
      created_at: EXPORTED_AT,
      updated_at: EXPORTED_AT,
      deleted_at: null,
      ingredients: [ingredient('gem-1')],
      steps: [{ id: 'gem-1-step', recipe_id: 'gem-1', position: 0, text: '煮込む' }],
      tags: [],
    };
    expect(hasApiDerivedContent(relabeled)).toBe(true);
    const parsed = parseBackup(file([relabeled], 1));
    const prepared = prepareRestoredRecipe(1, parsed.recipes[0]);
    expect(prepared.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(prepared.ingredients).toEqual([]);
    expect(prepared.steps).toEqual([]);
    expect(prepared.needsRefetch).toBe(true);
    expect(prepared.notes).toBe('メモ');
    expect(JSON.stringify(prepared)).not.toContain('api_source');
    expect(JSON.stringify(prepared)).not.toContain('gemini-test');

    const youtube = {
      ...relabeled,
      id: 'yt-1',
      api_source: 'youtube',
      api_expires_at: '2099-01-01T00:00:00.000Z',
      ingredients: [ingredient('yt-1')],
    };
    expect(hasApiDerivedContent(youtube)).toBe(true);
    const youtubePrepared = prepareRestoredRecipe(1, youtube);
    expect(youtubePrepared.title).toBe(YOUTUBE_BACKUP_TITLE);
    expect(youtubePrepared.ingredients).toEqual([]);
    expect(youtubePrepared.needsRefetch).toBe(true);
  });

  it('restores a version 2 needsRefetch false body and rejects api_* labels', () => {
    // BackupRecipe v2 has no api_* fields. A crafted file cannot smuggle a
    // YouTube body by adding api_source: the parser requires exact keys.
    const smuggled = {
      ...manualV2('smuggle'),
      title: 'YouTube body',
      needsRefetch: false,
      api_source: 'gemini_video',
      api_video_id: 'dQw4w9WgXcQ',
    };
    expect(() => parseBackup(file([smuggled], 2))).toThrow(BackupFormatError);

    const legitimate = manualV2('gemini-export');
    legitimate.title = '星空シチュー';
    legitimate.needsRefetch = false;
    const kept = prepareRestoredRecipe(2, parseBackup(file([legitimate], 2)).recipes[0]);
    expect(kept.title).toBe('星空シチュー');
    expect(kept.ingredients).toEqual(legitimate.ingredients);
    expect(kept.steps).toEqual(legitimate.steps);
    expect(kept.needsRefetch).toBe(false);
    expect(JSON.stringify(kept)).not.toContain('api_source');
  });
});
