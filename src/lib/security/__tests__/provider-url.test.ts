import { describe, it, expect } from 'vitest';
import {
  isPrivateIp,
  validateProviderBaseUrl,
  validateProviderBaseUrlSync,
} from '../provider-url';

describe('provider baseUrl validation (Stitch Loop SSRF)', () => {
  describe('sync checks', () => {
    it('accepts the default host for the provider', () => {
      expect(validateProviderBaseUrlSync('https://api.openai.com/v1', 'openai').ok).toBe(true);
      expect(
        validateProviderBaseUrlSync('https://generativelanguage.googleapis.com/v1beta', 'gemini').ok,
      ).toBe(true);
    });

    it('rejects http', () => {
      expect(validateProviderBaseUrlSync('http://api.openai.com/v1', 'openai').ok).toBe(false);
    });

    it('rejects off-allowlist hosts', () => {
      expect(validateProviderBaseUrlSync('https://evil.example/v1', 'openai').ok).toBe(false);
      // Lookalike suffix domain must not pass.
      expect(validateProviderBaseUrlSync('https://api.openai.com.evil.com/v1', 'openai').ok).toBe(false);
    });

    it('rejects localhost and literal IPs', () => {
      expect(validateProviderBaseUrlSync('https://localhost:8080/v1', 'openai').ok).toBe(false);
      expect(validateProviderBaseUrlSync('https://127.0.0.1:8080/v1', 'openai').ok).toBe(false);
      expect(validateProviderBaseUrlSync('https://10.0.0.5/v1', 'openai').ok).toBe(false);
      expect(validateProviderBaseUrlSync('https://169.254.169.254/v1', 'openai').ok).toBe(false);
    });

    it('rejects a host allowlisted for a different provider', () => {
      expect(validateProviderBaseUrlSync('https://api.anthropic.com', 'openai').ok).toBe(false);
    });
  });

  describe('isPrivateIp', () => {
    it.each([
      ['10.0.0.5', true],
      ['172.16.0.1', true],
      ['172.31.255.255', true],
      ['172.32.0.1', false],
      ['192.168.1.1', true],
      ['127.0.0.1', true],
      ['169.254.169.254', true],
      ['0.0.0.0', true],
      ['8.8.8.8', false],
      ['::1', true],
      ['fe80::1', true],
      ['2606:4700:4700::1111', false],
    ])('%s -> private=%s', (ip, expected) => {
      expect(isPrivateIp(ip)).toBe(expected);
    });
  });

  describe('async DNS checks', () => {
    it('accepts a host resolving to a public address', async () => {
      const res = await validateProviderBaseUrl('https://api.openai.com/v1', 'openai', async () => [
        { address: '93.184.216.34' },
      ]);
      expect(res.ok).toBe(true);
    });

    it('rejects DNS rebinding to a private address', async () => {
      const res = await validateProviderBaseUrl('https://api.openai.com/v1', 'openai', async () => [
        { address: '10.1.2.3' },
      ]);
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/non-public/);
    });

    it('rejects a host resolving to the cloud metadata address', async () => {
      const res = await validateProviderBaseUrl('https://api.openai.com/v1', 'openai', async () => [
        { address: '169.254.169.254' },
      ]);
      expect(res.ok).toBe(false);
    });

    it('fails closed when DNS lookup throws', async () => {
      const res = await validateProviderBaseUrl('https://api.openai.com/v1', 'openai', async () => {
        throw new Error('ENOTFOUND');
      });
      expect(res.ok).toBe(false);
    });
  });
});
