import type { CapabilityModuleSpec } from '@rp/shared';

/**
 * `sdk.images`: pictures made on demand by the server's image generator (a ComfyUI it reaches over
 * HTTP): a selfie in the character's own likeness and the outfit of the moment, or any picture the
 * character draws. Saved in the character's home under `images/`.
 */
export const imagesModule: CapabilityModuleSpec = {
  id: 'images',
  version: '1.0.0',
  title: 'Images',
  summary: 'Make a picture: a selfie of yourself in an outfit you choose, or anything you draw. Saved in your home; show or send it like any other image.',
  permission: 'pack',
  apiTypeName: 'ImagesApi',
  typings: `/** A picture the image generator made. */
interface GeneratedImage {
  /** The PNG in your home ("images/….png"): pass it to sdk.media.showImage, sdk.phone.flash, sdk.wallpaper.set… */
  file: AssetRef;
  /** The full prompt it was drawn from (your likeness and outfit included for a selfie). */
  prompt: string;
  /** The seed: pass it again with the same prompt for the same picture. */
  seed: number;
  width: number;
  height: number;
  /** How long it took to draw, ms. */
  durationMs: number;
  /** When it was drawn from a start picture (image): the denoise it was drawn with. */
  denoise?: number;
}

/**
 * Pictures made by the server's image generator (ComfyUI). Drawing takes a while (often 10 s to a
 * minute on a home GPU), so show or send the picture when it is ready, and keep the conversation
 * going meanwhile. Nothing fails silently: without an image generator, or when it fails, the call
 * throws CAPABILITY_FAILED naming why.
 */
interface ImagesApi {
  /**
   * Draw a picture. kind "selfie" (the default) draws you: your look from character.json comes
   * first, then the outfit, then what you ask for, so every selfie has your face. kind "picture"
   * draws only what you describe (a sketch you made, a place, an object).
   * @param req prompt: what the picture shows, in the checkpoint's own words (tags or a short
   *   description: pose, place, expression, light), up to 1000 characters. outfit: what you wear in a
   *   selfie ("black hoodie and a plaid skirt"). negative: what to keep out, on top of your own.
   *   width/height: 256..2048, multiples of 8 (default from your character, else 832 × 1216).
   *   seed: repeat a picture (default random). wait: false returns { id, requestId } at once and the
   *   picture arrives as an 'image-ready' event { id, requestId, image: GeneratedImage } (or
   *   'image-failed' { id, requestId, error }); id is your own name for it (default "image").
   *   image: a start picture to draw from (img2img), an AssetRef or path (e.g. an earlier .file):
   *   it is scaled to the size and sampled from, so the face, outfit and colours stay while the
   *   prompt moves the pose. strength: how far to move from it, 0..1 (default 0.6; lower keeps more).
   *   A character workflow gets it as {{initImage}} (a file name in ComfyUI's input; a blank one
   *   without image), {{hasInitImage}} (boolean) and {{denoise}} (strength, or 1 without image).
   * @returns The picture (with wait: false, { id, requestId, queued }: how many are drawn before it).
   * @throws CAPABILITY_FAILED { reason: 'not-configured' } when no image generator is set up,
   *   { reason: 'unreachable' } when it cannot be reached, { reason: 'failed' } when it could not draw,
   *   { reason: 'busy' } when too many pictures are already waiting.
   * @example const pic = await sdk.images.generate({ prompt: "mirror selfie, bedroom, soft lamp light, smiling", outfit: "oversized band t-shirt" });
   *   await sdk.media.showImage(pic.file, { durationMs: 8000 });
   * @example await sdk.images.generate({ kind: "picture", prompt: "pencil sketch of a cat asleep on a windowsill", wait: false, id: "drawing" });
   */
  generate(req: { prompt: string; kind?: "selfie" | "picture"; outfit?: string; negative?: string; width?: number; height?: number; seed?: number; image?: AssetRef | string; strength?: number; wait?: boolean; id?: string }): Promise<GeneratedImage | { id: string; requestId: string; queued: number }>;
  /** Whether pictures can be made now, and why not when they cannot. */
  status(): Promise<{ available: boolean; reason?: string; queued: number }>;
}`,
  docs: `Make pictures with the server's image generator. Requires the \`images\` capability.

- A selfie is you: \`generate({ prompt, outfit })\` puts your look (from your character.json) first, so describe only the moment: pose, place, expression, light, what you wear. A \`kind: "picture"\` is anything else you draw.
- Write the prompt the way the image model reads it: short tags or a plain description. No dialogue, no names of real people.
- It takes a while. In a reply, start it with \`wait: false\` and send the picture from your \`image-ready\` handler, or wait in an action that has nothing else to do. Only one picture is drawn at a time; \`status()\` says how many wait.
- The result is an AssetRef in your home: show it (\`sdk.media.showImage\`, on a phone too), flash it on the phone (\`sdk.phone.flash\`), set it as a wallpaper. Mention what it shows in your chat; the user may not be looking at the screen.
- A CAPABILITY_FAILED names what is missing (no image generator configured, unreachable, failed). Tell the user rather than retrying in a loop.

\`\`\`ts
const pic = await sdk.images.generate({ prompt: "selfie, cafe window seat, holding a latte, soft smile", outfit: "cream knit sweater" });
await sdk.media.showImage(pic.file, { durationMs: 8000 });
\`\`\``,
  methods: {
    generate: { description: 'Draw a picture with the image generator.' },
    status: { description: 'Whether pictures can be made now.' },
  },
};
