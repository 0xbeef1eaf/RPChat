import { describe, expect, it } from 'vitest';
import { checkWidgetAssetOptions, parseWidgetVariantBlobId, parseWidgetVariantKey, splitWidgetAssetPlaceholder, widgetVariant, widgetVariantBlobId, widgetVariantKey } from './widget-assets.js';

describe('widget asset placeholders and variants', () => {
  it('splits a placeholder into the asset and its checked options', () => {
    expect(splitWidgetAssetPlaceholder('home:images/a.png')).toEqual({ asset: 'home:images/a.png' });
    expect(splitWidgetAssetPlaceholder('home:images/a.png?blur=24&maxSize=256')).toEqual({ asset: 'home:images/a.png', options: { blur: 24, maxSize: 256 } });
    expect(splitWidgetAssetPlaceholder('media/x.png?maxSize=64&')).toEqual({ asset: 'media/x.png', options: { maxSize: 64 } });
    expect(splitWidgetAssetPlaceholder('media/x.png?')).toEqual({ asset: 'media/x.png' });
    expect(() => splitWidgetAssetPlaceholder('a.png?blur=0')).toThrow(/1–64/);
    expect(() => splitWidgetAssetPlaceholder('a.png?blur=65')).toThrow(/1–64/);
    expect(() => splitWidgetAssetPlaceholder('a.png?maxSize=16')).toThrow(/32–2048/);
    expect(() => splitWidgetAssetPlaceholder('a.png?blur=x')).toThrow(/number/);
    expect(() => splitWidgetAssetPlaceholder('a.png?width=3')).toThrow(/not an option/);
  });

  it('checks assetUrl options', () => {
    expect(checkWidgetAssetOptions(undefined)).toBeUndefined();
    expect(checkWidgetAssetOptions({})).toBeUndefined();
    expect(checkWidgetAssetOptions({ blur: 12.4 })).toEqual({ blur: 12 });
    expect(() => checkWidgetAssetOptions([])).toThrow();
    expect(() => checkWidgetAssetOptions({ blur: Number.NaN })).toThrow();
  });

  it('makes one variant per blur and size: blur alone is 512 px, maxSize alone is unblurred', () => {
    expect(widgetVariant(undefined)).toBeUndefined();
    expect(widgetVariant({ blur: 24 })).toEqual({ blur: 24, size: 512 });
    expect(widgetVariant({ maxSize: 128 })).toEqual({ blur: 0, size: 128 });
    expect(widgetVariantKey({ blur: 24, size: 256 })).toBe('b24-s256');
    expect(parseWidgetVariantKey('b24-s256')).toEqual({ blur: 24, size: 256 });
    expect(parseWidgetVariantKey('b0-s64')).toEqual({ blur: 0, size: 64 });
    for (const bad of ['b99-s256', 'b24-s4096', 'b24-s16', 'x', 'b1-s256-x']) expect(parseWidgetVariantKey(bad)).toBeUndefined();
  });

  it('round-trips variant blob ids for a home and a pack', () => {
    const v = { blur: 8, size: 300 };
    const home = widgetVariantBlobId(v, { source: 'home', ref: 'com.x.p/nyx' }, 'images/a b.png');
    expect(home).toBe('wvar:b8-s300:home:com.x.p/nyx/images/a b.png');
    expect(parseWidgetVariantBlobId(home)).toEqual({ variant: v, src: { source: 'home', ref: 'com.x.p/nyx' }, rel: 'images/a b.png' });
    const pack = widgetVariantBlobId(v, { source: 'pack', packId: 'com.x.p' }, 'media/v.mp4');
    expect(parseWidgetVariantBlobId(pack)).toEqual({ variant: v, src: { source: 'pack', packId: 'com.x.p' }, rel: 'media/v.mp4' });
    for (const bad of ['home:x/y', 'wvar:b8-s300:file:/etc/passwd', 'wvar:b8-s300:home:nope/a.png', 'wvar:b8-s300:home:com.x.p/nyx', 'wvar:b8-s300:pack:NOT_A_PACK/a.png', 'wvar:b8:pack:com.x.p/a.png']) expect(parseWidgetVariantBlobId(bad)).toBeUndefined();
  });
});
