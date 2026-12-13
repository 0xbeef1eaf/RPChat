import { describe, expect, it } from 'vitest';
import { mapJsonStrings, neutralAssetUrl, neutralAssetsIn, replaceNeutralAssetUrls, tagDesktopAssetUrl, untagDesktopAssetUrls } from './widget-page-urls.js';

describe('client-neutral widget asset URLs', () => {
  it('encodes each path segment', () => {
    expect(neutralAssetUrl('home', 'images/a b#1.png')).toBe('rpchat-asset://home/images/a%20b%231.png');
    expect(neutralAssetUrl('pack', 'media/x.png')).toBe('rpchat-asset://pack/media/x.png');
  });

  it('reads the neutral form back out of a tagged desktop URL, wherever it sits in the text', () => {
    const neutral = neutralAssetUrl('home', 'images/a.png');
    const tagged = tagDesktopAssetUrl('rp-asset://home-ab12/images/a.png', neutral);
    expect(tagged).toBe('rp-asset://home-ab12/images/a.png#rpchat-asset://home/images/a.png');
    // A tag again replaces the old fragment.
    expect(tagDesktopAssetUrl(tagged, neutral)).toBe(tagged);
    expect(untagDesktopAssetUrls(`<img src="${tagged}"> url(${tagged}) '${tagged}'`)).toBe(`<img src="${neutral}"> url(${neutral}) '${neutral}'`);
    expect(untagDesktopAssetUrls('http://127.0.0.1:9/a/b.png#rpchat-asset://pack/b.png')).toBe('rpchat-asset://pack/b.png');
    // Untagged desktop URLs stay as they are (the phone cannot load them).
    expect(untagDesktopAssetUrls('rp-asset://home-ab12/images/a.png')).toBe('rp-asset://home-ab12/images/a.png');
  });

  it('finds neutral URLs (not the fragment of a tagged one) and replaces them', () => {
    const text = '<img src="rpchat-asset://home/images/a%20b.png"><img src="rpchat-asset://pack/x.png">rp-asset://h/y.png#rpchat-asset://pack/y.png';
    const found = neutralAssetsIn(text);
    expect([...found]).toEqual([
      ['rpchat-asset://home/images/a%20b.png', 'home:images/a b.png'],
      ['rpchat-asset://pack/x.png', 'x.png'],
    ]);
    expect(replaceNeutralAssetUrls(text, new Map([['rpchat-asset://pack/x.png', 'D']]))).toBe(
      '<img src="rpchat-asset://home/images/a%20b.png"><img src="D">rp-asset://h/y.png#rpchat-asset://pack/y.png',
    );
    expect(neutralAssetsIn('rpchat-asset://home/%E0%A4%A.png').size).toBe(0);
  });

  it('maps the strings of a JSON value, not its keys', () => {
    expect(mapJsonStrings({ 'a-b': ['x', 1, { c: 'y', d: null }] }, (s) => s.toUpperCase())).toEqual({ 'a-b': ['X', 1, { c: 'Y', d: null }] });
  });
});
