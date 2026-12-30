import { fireEvent, render, screen } from '@testing-library/react-native';

import { GEMINI_FREE_TIER_CONSENT_JA, GEMINI_TERMS_URL } from '@/src/shared/gemini/constants';

import { GeminiConsentModal } from './GeminiConsentModal';

describe('GeminiConsentModal', () => {
  it('shows the free-tier sentence and terms URL, and dismiss does not grant', async () => {
    const onGrant = jest.fn();
    const onDecline = jest.fn();
    const onDismiss = jest.fn();
    await render(<GeminiConsentModal visible onGrant={onGrant} onDecline={onDecline} onDismiss={onDismiss} />);
    expect(screen.getByText('動画の解析について')).toBeTruthy();
    expect(screen.getByText(GEMINI_FREE_TIER_CONSENT_JA)).toBeTruthy();
    expect(screen.getByText(GEMINI_TERMS_URL)).toBeTruthy();
    expect(screen.getByText(/結果は確認して保存するまで/)).toBeTruthy();
    expect(screen.queryByText(/確認画面/)).toBeNull();
    expect(screen.getByText(/字幕を別途取得することはありません/)).toBeTruthy();
    fireEvent.press(screen.getByText('同意しない'));
    expect(onDecline).toHaveBeenCalledTimes(1);
    expect(onGrant).not.toHaveBeenCalled();
  });
});
