import { assessUrl, ipLiteralRisk } from './ssrf';

describe('IPv6 literal gaps', () => {
  const blocked = [
    '[::127.0.0.1]',
    '[::8.8.8.8]',
    '[::ffff:0:7f00:1]',
    '[::ffff:0:a00:1]',
    '[::ffff:7f00:1]',
    '[::ffff:127.0.0.1]',
    '[64:ff9b::a00:1]',
    '[64:ff9b::7f00:1]',
    '[64:ff9b::808:808]',
    '[64:ff9b:1::a00:1]',
    '[64:ff9b:1::7f00:1]',
    '[64:ff9b:1::808:808]',
    '[2001:0:4136:e378:8000:63bf:3fff:fdd2]',
    '[2001::1]',
    '[100::1]',
    '[100::]',
    '[2001:db8::1]',
    '[2002:7f00:1::]',
    '[2002:a00:1::]',
    '[::1]',
    '[::]',
    '0177.1',
    '0177.0.0.1',
    '192.88.99.1',
    '192.88.99.255',
    '[::ffff:192.88.99.1]',
    '[2002:c058:6301::]',
    '[3fff::1]',
    '[3fff:fff:ffff::1]',
    '[5f00::1]',
    '[5f00:ffff::1]',
    '[2001:2::1]',
    '[2001:2:0:ffff::1]',
  ];

  const allowed = [
    '[2001:4860:4860::8888]',
    '[2002:808:808::]',
    '[::ffff:808:808]',
    '8.8.8.8',
    '192.88.98.1',
    '192.88.100.1',
    '[3fff:1000::1]',
    '[5f01::1]',
    '[2001:2:1::1]',
  ];

  it('blocks compatible, translated, NAT64-private, Teredo, discard, docs, and 6to4-private', () => {
    for (const host of blocked) {
      expect(ipLiteralRisk(host)).toBe('blocked');
      expect(assessUrl(`http://${host}/`).ok).toBe(false);
    }
  });

  it('still allows public addresses, including public embedded forms', () => {
    for (const host of allowed) {
      expect(ipLiteralRisk(host)).toBe('public');
      expect(assessUrl(`http://${host}/`).ok).toBe(true);
    }
  });
});
