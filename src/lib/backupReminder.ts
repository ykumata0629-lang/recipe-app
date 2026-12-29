export const LAST_BACKUP_EXPORTED_AT_KEY = 'last_backup_exported_at';

/** Show the reminder when the last successful export was at least this many local days ago. */
export const BACKUP_REMINDER_DAYS = 30;

export const BACKUP_REMINDER_MESSAGE = 'しばらくバックアップしていません。書き出しておくと安心です。';

const DAY_MS = 24 * 60 * 60 * 1000;

function localDayUtc(date: Date): number {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
}

function formatYmd(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}/${month}/${day}`;
}

export function parseBackupExportedAt(value: string | null): Date | null {
  if (!value) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return parsed;
}

/** Local calendar days from the export date to `now`. */
export function localDaysSinceBackup(exported: Date, now: Date): number {
  return (localDayUtc(now) - localDayUtc(exported)) / DAY_MS;
}

export function formatLastBackupLabel(lastExportedAt: string | null): string {
  const parsed = parseBackupExportedAt(lastExportedAt);
  if (!parsed) return 'まだバックアップの書き出しをしていません';
  // The share sheet does not report whether the file was saved somewhere,
  // so this is the day the export sheet was opened and closed without an error.
  return `最後にバックアップの書き出しをした日: ${formatYmd(parsed)}`;
}

/**
 * A library with no recipes stays quiet. Otherwise remind when there has
 * never been an export, or the last one was 30 local days ago or older.
 */
export function shouldRemindBackup(input: {
  recipeCount: number;
  lastExportedAt: string | null;
  now: Date;
}): boolean {
  if (input.recipeCount < 1) return false;
  const exported = parseBackupExportedAt(input.lastExportedAt);
  if (!exported) return true;
  return localDaysSinceBackup(exported, input.now) >= BACKUP_REMINDER_DAYS;
}
