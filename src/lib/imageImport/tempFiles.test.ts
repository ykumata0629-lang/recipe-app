import { deleteAsync } from 'expo-file-system/legacy';

import { deleteTempUris, isDeletableTempUri } from './tempFiles';

jest.mock('expo-file-system/legacy', () => ({
  deleteAsync: jest.fn(async () => undefined),
}));

const deleteMock = jest.mocked(deleteAsync);

describe('temp photo files', () => {
  beforeEach(() => {
    deleteMock.mockClear();
  });

  it('deletes only file cache copies and is idempotent', async () => {
    expect(isDeletableTempUri('content://media/1')).toBe(false);
    expect(isDeletableTempUri('ph://asset')).toBe(false);
    expect(isDeletableTempUri('assets-library://photo')).toBe(false);
    expect(isDeletableTempUri('file:///cache/page.jpg')).toBe(true);
    await deleteTempUris([
      'content://media/original',
      'ph://gallery',
      'assets-library://kept',
      '',
      'file:///cache/page.jpg',
      'file:///tmp/manip.jpg',
    ]);
    expect(deleteMock).toHaveBeenCalledTimes(2);
    expect(deleteMock).toHaveBeenCalledWith('file:///cache/page.jpg', { idempotent: true });
    expect(deleteMock).toHaveBeenCalledWith('file:///tmp/manip.jpg', { idempotent: true });
  });

  it('ignores a delete that throws', async () => {
    deleteMock.mockRejectedValueOnce(new Error('gone'));
    await expect(deleteTempUris(['file:///cache/missing.jpg'])).resolves.toBeUndefined();
  });
});
