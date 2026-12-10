import { describe, expect, it } from 'vitest';
import { fixExtension } from './client.js';

describe('fixExtension', () => {
  it('replaces a media extension that disagrees with the content type', () => {
    expect(fixExtension('01-affreschi.jpg', 'image/png')).toBe('01-affreschi.png');
    expect(fixExtension('clip.mov', 'video/mp4')).toBe('clip.mp4');
  });
  it('keeps a matching extension, jpeg spelled either way', () => {
    expect(fixExtension('a.png', 'image/png')).toBe('a.png');
    expect(fixExtension('a.jpeg', 'image/jpeg')).toBe('a.jpeg');
    expect(fixExtension('a.JPG', 'image/jpeg; charset=binary')).toBe('a.JPG');
  });
  it('adds the extension when there is none or it is not a media one', () => {
    expect(fixExtension('scatto', 'image/webp')).toBe('scatto.webp');
    expect(fixExtension('scatto.v2', 'image/png')).toBe('scatto.v2.png');
  });
  it('leaves names alone for unknown types', () => {
    expect(fixExtension('dati.jpg', 'application/octet-stream')).toBe('dati.jpg');
    expect(fixExtension('dati', 'application/octet-stream')).toBe('dati');
  });
});
