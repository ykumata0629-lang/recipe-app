import * as DocumentPicker from 'expo-document-picker';
import { Directory, File, Paths } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';

import { exportBackup } from '@/src/db/backup';
import {
  BACKUP_LIMITS,
  BACKUP_TOO_LARGE_MESSAGE,
  serializeBackup,
  utf8ByteLength,
} from '@/src/lib/backup';

export const MAX_BACKUP_BYTES = BACKUP_LIMITS.maxBytes;

export class BackupTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BackupTransferError';
  }
}

const TOO_LARGE = BACKUP_TOO_LARGE_MESSAGE;
const UNKNOWN_SIZE =
  'バックアップファイルのサイズが分からないため、読み込みを中止しました。データは変更していません。';

function fileName(now: Date): string {
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  return `recipe-app-backup-${stamp}.json`;
}

const BACKUP_FILE_PATTERN = /^recipe-app-backup-.*\.json$/;

/**
 * The share target (Drive, Gmail, ...) may read the content URI after
 * shareAsync resolves, so a shared file is removed on the next export instead.
 */
function removeStaleBackups(): void {
  try {
    for (const entry of new Directory(Paths.cache).list()) {
      if (entry instanceof File && BACKUP_FILE_PATTERN.test(entry.name)) {
        try {
          entry.delete();
        } catch {
          // Best effort. A leftover holds recipes only, never the token.
        }
      }
    }
  } catch {
    // Listing the cache is best effort.
  }
}

function knownByteSize(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return value;
}

function fileByteSize(file: File): number | null {
  try {
    const direct = knownByteSize(file.size);
    if (direct != null) return direct;
  } catch {
    // Size is unavailable on this URI. Fall through to info().
  }
  try {
    return knownByteSize(file.info().size);
  } catch {
    return null;
  }
}

/**
 * Write the backup JSON into the cache directory and open the share sheet.
 * Resolves with the export time when the share sheet finishes without an error.
 */
export async function shareBackup(now: Date = new Date()): Promise<Date> {
  const backup = await exportBackup(now);
  const json = serializeBackup(backup);
  removeStaleBackups();
  const file = new File(Paths.cache, fileName(now));
  try {
    file.create({ overwrite: true });
    await file.write(json);
  } catch {
    throw new BackupTransferError('バックアップファイルを書き出せませんでした。');
  }
  try {
    const available = await isAvailableAsync();
    if (!available) {
      throw new BackupTransferError('この端末では共有シートを開けません。');
    }
    await shareAsync(file.uri, {
      mimeType: 'application/json',
      dialogTitle: 'バックアップを書き出す',
      UTI: 'public.json',
    });
  } catch (error) {
    if (error instanceof BackupTransferError) throw error;
    throw new BackupTransferError('バックアップの共有を完了できませんでした。');
  }
  return now;
}

/**
 * Pick a JSON file and return its text. Cancel resolves to null.
 * Refuses files over 20 MiB before reading, using the picker size when present
 * and the expo-file-system File size. If neither size is known, refuses.
 */
export async function pickBackupText(): Promise<string | null> {
  const picked = await DocumentPicker.getDocumentAsync({
    type: ['application/json', 'text/plain', 'application/octet-stream'],
    copyToCacheDirectory: true,
    multiple: false,
  });
  if (picked.canceled) return null;
  const asset = picked.assets[0];
  if (!asset?.uri) return null;
  const pickerSize = knownByteSize(asset.size);
  if (pickerSize != null && pickerSize > MAX_BACKUP_BYTES) {
    throw new BackupTransferError(TOO_LARGE);
  }
  try {
    const file = new File(asset.uri);
    const size = fileByteSize(file);
    if (size != null && size > MAX_BACKUP_BYTES) {
      throw new BackupTransferError(TOO_LARGE);
    }
    if (pickerSize == null && size == null) {
      throw new BackupTransferError(UNKNOWN_SIZE);
    }
    const text = await file.text();
    if (utf8ByteLength(text) > MAX_BACKUP_BYTES) {
      throw new BackupTransferError(TOO_LARGE);
    }
    return text.replace(/^\uFEFF/, '');
  } catch (error) {
    if (error instanceof BackupTransferError) throw error;
    throw new BackupTransferError('バックアップファイルを読み取れませんでした。');
  }
}
