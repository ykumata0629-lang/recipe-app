import { fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { clearAllConfirmedImageDrafts, putConfirmedImageDraft } from '@/src/lib/imageDraft/confirmedDraftStore';

import RecipeEditScreen from '../../app/recipe/edit';
import { createRecipe, getRecipe, updateRecipe } from '@/src/db/recipes';

const mockParams: { current: { imageDraftId?: string; id?: string } } = { current: {} };
const mockReplace = jest.fn();
const mockRouter = { back: jest.fn(), push: jest.fn(), replace: mockReplace, canGoBack: () => true };
const mockNavigation = { setOptions: jest.fn(), addListener: () => () => {} };

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams.current,
  useRouter: () => mockRouter,
  useNavigation: () => mockNavigation,
}));

jest.mock('@/src/db/recipes', () => ({
  createRecipe: jest.fn(),
  updateRecipe: jest.fn(),
  getRecipe: jest.fn(),
  purgeExpiredYoutubeData: jest.fn(),
}));

const createRecipeMock = jest.mocked(createRecipe);

function draftId(): string {
  return putConfirmedImageDraft({
    title: '肉じゃが',
    servings: null,
    servingsText: null,
    ingredients: [{ name: '牛肉', quantity: null, unit: null, note: '【肉】', raw: '【肉】' }],
    steps: [{ text: '下ごしらえ\n切る' }],
    uncertain: ['写真が暗い'],
    batchId: 'imgBatch001',
    modelId: 'magazine-model-id',
    createdAtIso: '2026-06-01T00:00:00.000Z',
  });
}

describe('recipe edit image draft', () => {
  beforeEach(() => {
    mockParams.current = {};
    clearAllConfirmedImageDrafts();
    mockReplace.mockReset();
    createRecipeMock.mockReset();
    createRecipeMock.mockResolvedValue('created-id');
    jest.mocked(updateRecipe).mockReset();
    jest.mocked(getRecipe).mockReset();
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearAllConfirmedImageDrafts();
  });

  it('saves a confirmed photo draft as gemini_image without a photo', async () => {
    mockParams.current = { imageDraftId: draftId() };
    await render(<RecipeEditScreen />);
    await screen.findByText('保存');
    expect(screen.getByDisplayValue('肉じゃが')).toBeTruthy();
    expect(screen.getByDisplayValue('写真が暗い')).toBeTruthy();
    await fireEvent.press(screen.getByText('保存'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    const payload = createRecipeMock.mock.calls[0]![0];
    expect(payload.api).toMatchObject({
      api_source: 'gemini_image',
      api_video_id: 'imgBatch001',
      api_model_id: 'magazine-model-id',
      api_expires_at: null,
    });
    expect(payload.api?.api_source === 'gemini_image' && payload.api.api_fetched_at).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
    );
    expect(payload.image_uri).toBeNull();
    expect(payload.image_origin).toBeNull();
    expect(payload.source_url).toBeNull();
    expect(payload.servings_unknown).toBe(true);
    expect(payload.ingredients).toEqual([
      expect.objectContaining({ name: '牛肉', quantity: null, note: '【肉】' }),
    ]);
    expect(payload.steps).toEqual([{ text: '下ごしらえ\n切る' }]);
    expect(payload.notes).toBe('写真が暗い');
  });

  it('copies a printed serving range into the notes and leaves the count unknown', async () => {
    const id = putConfirmedImageDraft({
      title: '煮物',
      servings: null,
      servingsText: '2〜3人分',
      ingredients: [{ name: '大根', quantity: null, unit: null, note: '適量', raw: '適量' }],
      steps: [{ text: '煮る' }],
      uncertain: ['写真が暗い'],
      batchId: 'imgBatch002',
      modelId: 'magazine-model-id',
      createdAtIso: '2026-06-01T00:00:00.000Z',
    });
    mockParams.current = { imageDraftId: id };
    await render(<RecipeEditScreen />);
    expect(await screen.findByDisplayValue('写真が暗い\n人数（写真の表記）: 2〜3人分')).toBeTruthy();
    await fireEvent.press(screen.getByText('保存'));
    const payload = createRecipeMock.mock.calls[0]![0];
    expect(payload.servings_unknown).toBe(true);
    expect(payload.notes).toBe('写真が暗い\n人数（写真の表記）: 2〜3人分');
  });

  it('does not save when the photo draft is missing', async () => {
    mockParams.current = { imageDraftId: 'missing' };
    await render(<RecipeEditScreen />);
    await screen.findByText('保存');
    await fireEvent.changeText(screen.getByPlaceholderText('例: カレーライス'), '架空');
    await fireEvent.press(screen.getByText('保存'));
    expect(createRecipeMock).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('保存できません', expect.stringMatching(/写真の下書き/));
  });
});
