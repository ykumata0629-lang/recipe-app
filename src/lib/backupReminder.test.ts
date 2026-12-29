import {
  BACKUP_REMINDER_DAYS,
  BACKUP_REMINDER_MESSAGE,
  formatLastBackupLabel,
  localDaysSinceBackup,
  shouldRemindBackup,
} from './backupReminder';

describe('backup reminder', () => {
  const now = new Date(2026, 11, 29, 21, 0, 0);

  it('formats the last export as a local date', () => {
    expect(BACKUP_REMINDER_DAYS).toBe(30);
    expect(BACKUP_REMINDER_MESSAGE).toContain('バックアップ');
    const exported = new Date(2026, 11, 1, 9, 0, 0);
    expect(formatLastBackupLabel(exported.toISOString())).toBe('最後にバックアップの書き出しをした日: 2026/12/01');
    expect(formatLastBackupLabel(null)).toBe('まだバックアップの書き出しをしていません');
    expect(formatLastBackupLabel('not-a-date')).toBe('まだバックアップの書き出しをしていません');
  });

  it('reminds after 30 local days, on a first export, and stays quiet with no recipes', () => {
    const thirty = new Date(2026, 10, 29, 0, 30, 0);
    const twentyNine = new Date(2026, 10, 30, 23, 0, 0);
    expect(localDaysSinceBackup(thirty, now)).toBe(30);
    expect(localDaysSinceBackup(twentyNine, now)).toBe(29);
    expect(shouldRemindBackup({ recipeCount: 2, lastExportedAt: thirty.toISOString(), now })).toBe(true);
    expect(shouldRemindBackup({ recipeCount: 2, lastExportedAt: twentyNine.toISOString(), now })).toBe(false);
    expect(shouldRemindBackup({ recipeCount: 1, lastExportedAt: null, now })).toBe(true);
    expect(shouldRemindBackup({ recipeCount: 0, lastExportedAt: null, now })).toBe(false);
    expect(shouldRemindBackup({ recipeCount: 0, lastExportedAt: thirty.toISOString(), now })).toBe(false);
  });
});
