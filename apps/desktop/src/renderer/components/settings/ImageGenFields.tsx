import { useState } from 'react';
import { DEFAULT_IMAGE_GEN_SETTINGS, type AppSettings, type ImageGenSettings } from '@rp/shared';

type TextKey = 'comfyUrl' | 'checkpoint' | 'sampler' | 'scheduler';
type NumberKey = 'steps' | 'cfg';

const LIMITS: Record<NumberKey, { min: number; max: number; step: number }> = {
  steps: { min: 1, max: 150, step: 1 },
  cfg: { min: 1, max: 30, step: 0.5 },
};

/**
 * `settings.images`: the ComfyUI the server draws pictures with for `sdk.images.generate`
 * (selfies in the character's likeness, anything a character draws), and its default checkpoint.
 */
export function ImageGenFields({ settings, patch }: { settings: AppSettings; patch: (p: Partial<AppSettings>) => Promise<boolean> | void }) {
  const images: ImageGenSettings = { ...DEFAULT_IMAGE_GEN_SETTINGS, ...settings.images };
  const [draft, setDraft] = useState<Partial<Record<TextKey | NumberKey, string>>>({});
  const patchImages = (p: Partial<ImageGenSettings>) => void patch({ images: { ...images, ...p } });

  const commitText = (key: TextKey) => {
    const value = draft[key];
    if (value === undefined) return;
    setDraft((d) => ({ ...d, [key]: undefined }));
    const next = key === 'comfyUrl' ? value.trim().replace(/\/+$/, '') : value.trim();
    if (next !== images[key]) patchImages({ [key]: next } as Partial<ImageGenSettings>);
  };
  const commitNumber = (key: NumberKey) => {
    const value = draft[key];
    if (value === undefined) return;
    setDraft((d) => ({ ...d, [key]: undefined }));
    const n = Number(value);
    const { min, max } = LIMITS[key];
    if (!Number.isFinite(n)) return;
    const next = Math.min(max, Math.max(min, key === 'steps' ? Math.round(n) : n));
    if (next !== images[key]) patchImages({ [key]: next } as Partial<ImageGenSettings>);
  };
  const text = (key: TextKey, label: string, placeholder: string, hint: string) => (
    <div className="field">
      <label htmlFor={`images-${key}`}>{label}</label>
      <input
        id={`images-${key}`}
        type="text"
        value={draft[key] ?? images[key]}
        placeholder={placeholder}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        onBlur={() => commitText(key)}
        onKeyDown={(e) => e.key === 'Enter' && commitText(key)}
      />
      <span className="field-hint">{hint}</span>
    </div>
  );
  const number = (key: NumberKey, label: string, hint: string) => (
    <div className="field">
      <label htmlFor={`images-${key}`}>{label}</label>
      <input
        id={`images-${key}`}
        type="number"
        min={LIMITS[key].min}
        max={LIMITS[key].max}
        step={LIMITS[key].step}
        value={draft[key] ?? String(images[key])}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        onBlur={() => commitNumber(key)}
        onKeyDown={(e) => e.key === 'Enter' && commitNumber(key)}
      />
      <span className="field-hint">{hint}</span>
    </div>
  );
  return (
    <>
      <h3 style={{ marginTop: 18 }}>Images</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        The ComfyUI that draws pictures for characters (<code>sdk.images</code>): selfies in their own likeness, outfit checks, drawings. The server calls it,
        so the address must be reachable from the server (this machine, or a GPU machine on your tailnet). Empty turns pictures off.
      </p>
      <div className="field-grid">
        {text('comfyUrl', 'ComfyUI URL', 'http://127.0.0.1:8188', 'Start ComfyUI with --listen on an address the server can reach.')}
        {text('checkpoint', 'Default checkpoint', 'sdxl/model.safetensors', 'As ComfyUI lists it under models/checkpoints. A character can name its own in character.json (images.checkpoint).')}
        {number('steps', 'Steps', `Sampler steps (default ${DEFAULT_IMAGE_GEN_SETTINGS.steps}). Fewer is faster.`)}
        {number('cfg', 'CFG', `How closely to follow the prompt (default ${DEFAULT_IMAGE_GEN_SETTINGS.cfg}).`)}
        {text('sampler', 'Sampler', DEFAULT_IMAGE_GEN_SETTINGS.sampler, 'A KSampler sampler name, e.g. dpmpp_2m, euler_ancestral.')}
        {text('scheduler', 'Scheduler', DEFAULT_IMAGE_GEN_SETTINGS.scheduler, 'A KSampler scheduler name, e.g. karras, normal.')}
      </div>
    </>
  );
}
