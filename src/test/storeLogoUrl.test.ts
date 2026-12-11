import { describe, expect, it } from 'vitest';
import { isCompleteLogoHttpUrl, isSavableLogoBase64, isSavableLogoUrl } from '@/lib/storeLogoUrl';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';

describe('store logo values the backend accepts', () => {
  it('matches the backend rule for logo_url', () => {
    for (const ok of ['', null, undefined, 'https://cdn.kedai.id/logo.png', 'http://kedai.id/a.jpg', PNG, ' https://kedai.id/a.png ']) {
      expect(isSavableLogoUrl(ok), String(ok)).toBe(true);
    }
    for (const bad of ['javascript:alert(1)', 'https://', 'htt', 'ftp://kedai.id/a.png', 'https://kedai.id/"x', 'data:text/html;base64,AAAA', 42]) {
      expect(isSavableLogoUrl(bad), String(bad)).toBe(false);
    }
  });

  it('accepts only an uploaded image in logo_base64', () => {
    expect(isSavableLogoBase64(PNG)).toBe(true);
    expect(isSavableLogoBase64('')).toBe(true);
    expect(isSavableLogoBase64('https://kedai.id/logo.png')).toBe(false);
  });

  it('treats a link as complete only once the host has a domain', () => {
    expect(isCompleteLogoHttpUrl('https://tokoku')).toBe(false);
    expect(isCompleteLogoHttpUrl('https://tokoku.')).toBe(false);
    expect(isCompleteLogoHttpUrl('https://tokoku.com')).toBe(true);
    expect(isCompleteLogoHttpUrl('http://localhost:5173/logo.png')).toBe(true);
  });
});
