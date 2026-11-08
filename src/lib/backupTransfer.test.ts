/**
 * @jest-environment node
 */
import * as DocumentPicker from 'expo-document-picker';

import { MAX_BACKUP_BYTES, BackupTransferError, pickBackupText } from './backupTransfer';

const mockFs = {
  size: 12 as number | null,
  infoSize: undefined as number | undefined,
  text: jest.fn(async () => '{"ok":true}'),
};

jest.mock('expo-document-picker', () => ({
  getDocumentAsync: jest.fn(),
}));

jest.mock('expo-file-system', () => ({
  File: jest.fn().mockImplementation(() => ({
    get size() {
      return mockFs.size;
    },
    info() {
      return { exists: true, size: mockFs.infoSize };
    },
    text() {
      return mockFs.text();
    },
    uri: 'file:///cache/backup.json',
    exists: true,
    delete() {},
    create() {},
    async write() {},
  })),
  Paths: { cache: 'cache://' },
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(),
  shareAsync: jest.fn(),
}));

jest.mock('@/src/db/backup', () => ({
  exportBackup: jest.fn(),
}));

const getDocumentAsync = DocumentPicker.getDocumentAsync as jest.Mock;

function pick(size: number | undefined) {
  getDocumentAsync.mockResolvedValue({
    canceled: false,
    assets: [{ uri: 'file:///cache/picked.json', name: 'picked.json', size }],
  });
}

beforeEach(() => {
  mockFs.size = 12;
  mockFs.infoSize = undefined;
  mockFs.text.mockClear();
  mockFs.text.mockResolvedValue('\uFEFF{"ok":true}');
  getDocumentAsync.mockReset();
});

describe('pickBackupText size limits', () => {
  it('refuses a picker size over 20 MiB before reading', async () => {
    pick(MAX_BACKUP_BYTES + 1);
    await expect(pickBackupText()).rejects.toBeInstanceOf(BackupTransferError);
    expect(mockFs.text).not.toHaveBeenCalled();
  });

  it('refuses a File size over 20 MiB even when the picker size is small', async () => {
    pick(100);
    mockFs.size = MAX_BACKUP_BYTES + 5;
    await expect(pickBackupText()).rejects.toBeInstanceOf(BackupTransferError);
    expect(mockFs.text).not.toHaveBeenCalled();
  });

  it('uses the File size when the picker size is missing', async () => {
    pick(undefined);
    mockFs.size = MAX_BACKUP_BYTES + 1;
    await expect(pickBackupText()).rejects.toBeInstanceOf(BackupTransferError);
    expect(mockFs.text).not.toHaveBeenCalled();
  });

  it('refuses when neither the picker nor the File reports a size', async () => {
    pick(undefined);
    mockFs.size = null;
    mockFs.infoSize = undefined;
    await expect(pickBackupText()).rejects.toBeInstanceOf(BackupTransferError);
    expect(mockFs.text).not.toHaveBeenCalled();
  });

  it('reads when the picker size is missing and the File size is known', async () => {
    pick(undefined);
    mockFs.size = null;
    mockFs.infoSize = 40;
    await expect(pickBackupText()).resolves.toBe('{"ok":true}');
    expect(mockFs.text).toHaveBeenCalledTimes(1);
  });

  it('reads when both sizes are within 20 MiB', async () => {
    pick(80);
    mockFs.size = 80;
    await expect(pickBackupText()).resolves.toBe('{"ok":true}');
  });
});
