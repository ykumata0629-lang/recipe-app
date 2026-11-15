import {
  waitFor, fireEvent, render, screen } from '@testing-library/react-native';
import { Alert } from 'react-native';

import { clearAllConfirmedVideoDrafts, putConfirmedVideoDraft } from '@/src/lib/videoDraft/confirmedDraftStore';

import RecipeEditScreen from '../../app/recipe/edit';
import { createRecipe, getRecipe, purgeExpiredYoutubeData, updateRecipe } from '@/src/db/recipes';

const mockParams: { current: { id?: string; draftId?: string; videoDraftId?: string } } = {
  current: {},
};
const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockRouter = { back: mockBack, push: mockPush, replace: mockReplace, canGoBack: () => true };
const mockNavigation = {
  setOptions: jest.fn(),
  addListener: () => () => {},
};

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
const updateRecipeMock = jest.mocked(updateRecipe);
const getRecipeMock = jest.mocked(getRecipe);
const purgeMock = jest.mocked(purgeExpiredYoutubeData);

const freshDescription = {
  retrievedAt: '2026-05-01T00:00:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z',
};

function videoSession(idFingerprint: string, expiresAt: string = freshDescription.expiresAt) {
  const meta = { retrievedAt: freshDescription.retrievedAt, expiresAt };
  return putConfirmedVideoDraft({
    draftFingerprint: idFingerprint,
    recipeDraft: {
      ingredients: [
        { name: '架空塩', quantity: null, unit: null, note: '【調味料】少々', raw: '【調味料】少々' },
      ],
      steps: [{ text: '混ぜる' }],
    },
    provenance: {
      video: meta,
      earliestExpiresAt: expiresAt,
    },
    sourceUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    videoId: 'dQw4w9WgXcQ',
    modelId: null,
    fetchedAt: meta.retrievedAt,
    createdAtIso: '2026-06-01T00:00:00.000Z',
    label: 'synthetic',
  });
}

function descriptionOnlySession() {
  return putConfirmedVideoDraft({
    draftFingerprint: 'description-only',
    recipeDraft: { ingredients: [], steps: [] },
    provenance: {
      description: freshDescription,
      earliestExpiresAt: freshDescription.expiresAt,
    },
    sourceUrl: null,
    videoId: null,
    modelId: null,
    fetchedAt: null,
    createdAtIso: '2026-06-01T00:00:00.000Z',
    label: 'synthetic',
  });
}

async function typeTitleAndSave(title: string) {
  await screen.findByText('保存');
  await fireEvent.changeText(screen.getByPlaceholderText('例: カレーライス'), title);
  await fireEvent.press(screen.getByText('保存'));
}

describe('recipe edit video draft mount', () => {
  beforeEach(() => {
    mockParams.current = {};
    clearAllConfirmedVideoDrafts();
    mockBack.mockReset();
    mockPush.mockReset();
    mockReplace.mockReset();
    createRecipeMock.mockReset();
    updateRecipeMock.mockReset();
    getRecipeMock.mockReset();
    purgeMock.mockReset();
    createRecipeMock.mockResolvedValue('created-id');
    updateRecipeMock.mockResolvedValue(undefined);
    getRecipeMock.mockResolvedValue(null);
    purgeMock.mockResolvedValue(0);
    jest.spyOn(Alert, 'alert').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    clearAllConfirmedVideoDrafts();
  });

  it('S1 blocks save when videoDraftId has no session', async () => {
    mockParams.current = { videoDraftId: 'missing-session' };
    await render(<RecipeEditScreen />);
    await typeTitleAndSave('架空カレー');
    expect(createRecipeMock).not.toHaveBeenCalled();
    expect(updateRecipeMock).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('保存できません', expect.any(String));
  });

  it('S2 does not hydrate or save when id and videoDraftId are both set', async () => {
    const liveId = videoSession('live-with-id');
    mockParams.current = { id: 'recipe-1', videoDraftId: liveId };
    await render(<RecipeEditScreen />);
    await typeTitleAndSave('架空カレー');
    expect(getRecipeMock).not.toHaveBeenCalled();
    expect(createRecipeMock).not.toHaveBeenCalled();
    expect(updateRecipeMock).not.toHaveBeenCalled();
  });

  it('S3 saves a fresh video session as gemini_video and keeps the draft note', async () => {
    const liveId = videoSession('with-video');
    mockParams.current = { videoDraftId: liveId };
    await render(<RecipeEditScreen />);
    await typeTitleAndSave('架空カレー');
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(createRecipeMock).toHaveBeenCalledWith(
      expect.objectContaining({
        title: '架空カレー',
        api: {
          api_source: 'gemini_video',
          api_video_id: 'dQw4w9WgXcQ',
          api_model_id: null,
          api_fetched_at: freshDescription.retrievedAt,
          api_expires_at: null,
        },
        ingredients: [expect.objectContaining({ name: '架空塩', quantity: null, note: '【調味料】少々' })],
      }),
    );
    expect(updateRecipeMock).not.toHaveBeenCalled();
  });

  it('blocks save when the video source is expired', async () => {
    const liveId = videoSession('expired-video', '2020-01-01T00:00:00.000Z');
    mockParams.current = { videoDraftId: liveId };
    await render(<RecipeEditScreen />);
    await typeTitleAndSave('架空カレー');
    expect(createRecipeMock).not.toHaveBeenCalled();
    expect(Alert.alert).toHaveBeenCalledWith('保存できません', expect.any(String));
  });

  it('manual create with no ids still calls createRecipe once', async () => {
    mockParams.current = {};
    await render(<RecipeEditScreen />);
    await typeTitleAndSave('手入力');
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    expect(updateRecipeMock).not.toHaveBeenCalled();
  });

  it('double Save on a fresh description-only session calls createRecipe at most once', async () => {
    let release: (id: string) => void = () => {};
    createRecipeMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    );
    const liveId = descriptionOnlySession();
    mockParams.current = { videoDraftId: liveId };
    await render(<RecipeEditScreen />);
    await screen.findByText('保存');
    await fireEvent.changeText(screen.getByPlaceholderText('例: カレーライス'), '説明だけ');
    await fireEvent.press(screen.getByText('保存'));
    await fireEvent.press(screen.getByText('保存中…'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
    release('created-id');
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/recipe/created-id'));
    // The lock stays held while the screen closes, so a late tap cannot save again.
    await fireEvent.press(screen.getByText('保存中…'));
    expect(createRecipeMock).toHaveBeenCalledTimes(1);
  });
});
