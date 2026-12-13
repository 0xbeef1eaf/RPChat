import { describe, expect, it } from 'vitest';
import { rejectWidgetAssetOptions, widgetAssetSource, widgetPlaceholderAsset } from './widget-assets.js';

describe('widget asset placeholders', () => {
  it('reads the asset of a placeholder, and refuses a query with a pointer to CSS blur', () => {
    expect(widgetPlaceholderAsset(' home:images/a.png ')).toBe('home:images/a.png');
    expect(widgetPlaceholderAsset('media/x.png')).toBe('media/x.png');
    for (const old of ['home:images/a.png?blur=24&maxSize=256', 'media/x.png?maxSize=64', 'media/x.png?']) {
      expect(() => widgetPlaceholderAsset(old)).toThrow(/filter: blur/);
    }
  });

  it('takes no assetUrl options', () => {
    expect(() => rejectWidgetAssetOptions(undefined)).not.toThrow();
    expect(() => rejectWidgetAssetOptions(null)).not.toThrow();
    expect(() => rejectWidgetAssetOptions({ blur: 24 })).toThrow(/filter: blur/);
    expect(() => rejectWidgetAssetOptions({ maxSize: 256 })).toThrow(/INVALID_ARGUMENT|filter: blur/);
  });

  it('splits home files from pack paths', () => {
    expect(widgetAssetSource('home:images/a.png')).toEqual({ source: 'home', path: 'images/a.png' });
    expect(widgetAssetSource('media/a.png')).toEqual({ source: 'pack', path: 'media/a.png' });
  });
});
