import type { CapabilityModuleSpec } from '@rp/shared';

export const wallpaperModule: CapabilityModuleSpec = {
  id: 'wallpaper',
  version: '1.2.0',
  title: 'Desktop wallpaper',
  summary: "Change the user's desktop wallpaper to a pack image (runs the user's configured wallpaper command), or the paired phone's.",
  permission: 'pack',
  apiTypeName: 'WallpaperApi',
  typings: `/**
 * Set the desktop wallpaper to an image from the pack. The app runs the wallpaper command
 * the user configured in Settings (e.g. swww, hyprpaper, gsettings, or a Windows/macOS default),
 * so the effect depends on their setup. Requires the 'wallpaper' capability.
 */
interface WallpaperApi {
  /**
   * Set the wallpaper to a pack image.
   * @param asset An AssetRef or pack-relative path of an image.
   * @param options monitor: restrict to one monitor when the user's command supports {monitor}.
   *   device: 'auto' (default: the device the user is on, else the best one that can), "desktop",
   *   "phone" or a device id or name. On a phone (Android, the rpchat companion app, with its wallpaper
   *   switch on) it sets the phone's wallpaper. screen: "home" (default), "lock" or "both";
   *   the lock screen is seen by anyone nearby, so it has its own switch on the phone and should get
   *   tame images. The phone saves its old wallpaper first. With no device that can (offline,
   *   driving), it fails with CAPABILITY_FAILED, details { reason: "no-device", ability: "wallpaper", devices }.
   * @returns Which asset is now set (as this app knows it), and the device and screen when on a phone.
   * @example await sdk.wallpaper.set("media/images/night-sky.png");
   * @example await sdk.wallpaper.set("media/images/spiral.png", { device: "phone", screen: "home" });
   */
  set(asset: AssetRef | string, options?: { monitor?: MonitorSelector; device?: 'auto' | "desktop" | "phone" | string; screen?: "home" | "lock" | "both" }): Promise<{ asset: string; device?: string; screen?: string }>;
  /**
   * Restore the wallpaper the user configured as their default in Settings. Resolves to false
   * (without error) when they have not configured one. With device: "phone", put back the phone's
   * own wallpaper on every screen this app changed (true when there was something to put back).
   */
  restore(options?: { device?: 'auto' | "desktop" | "phone" | string }): Promise<boolean>;
  /** The pack asset this app last set as wallpaper in this session, or null. */
  current(): Promise<{ asset: string | null }>;
}`,
  docs: `Swap the user's wallpaper for a picture from the pack. Requires the \`wallpaper\` capability and a wallpaper command configured by the user; if none is configured (or its program is not installed) the call fails with CAPABILITY_FAILED and the message names what is missing and where to set it (Settings → Commands) — tell the user, do not retry.

- Use it sparingly and purposefully (a scene change, a reward, a mood), and offer \`restore()\` when the moment passes.
- It goes to the device the user is on (\`device: 'auto'\`), else the best one that can; \`device: "phone"\` or \`"desktop"\` pins it. On a phone (Android) it sets the paired phone's wallpaper. The phone saves the old one first and puts it back on \`restore({ device: "phone" })\` or when the user presses Stop. When it cannot save it (Android 13+ without the app's "All files access", or a live wallpaper) it does not change the wallpaper at all: CAPABILITY_FAILED with \`details: { reason: 'cannot-save-wallpaper', screen }\`. Tell the user to allow it in the phone app's settings; do not retry. Use tame images on the lock screen (\`screen: "lock"\`): anyone nearby sees it.
- Prefer large images; check \`sdk.display.monitors()\` for resolutions if the pack has several sizes.
- Pack authors mark suitable images with the \`wallpaper\` tag (folder \`media/images/wallpapers/\` or media.json); pick with \`sdk.pack.findAssets({ tags: ["wallpaper"] })\` rather than using a portrait or a small picture.

\`\`\`ts
const [pick] = await sdk.pack.findAssets({ tags: ["wallpaper", "night"], kind: "image" });
if (pick) await sdk.wallpaper.set(pick);
await sdk.timers.schedule(30 * 60 * 1000, { restoreWallpaper: true }, { label: "restore wallpaper" });
\`\`\``,
  methods: {
    set: { description: "Change the desktop wallpaper to a pack image (via the user's command).", dangerous: true },
    restore: { description: "Restore the user's configured default wallpaper." },
    current: { description: 'Which pack image is currently set as wallpaper by this app.' },
  },
};
