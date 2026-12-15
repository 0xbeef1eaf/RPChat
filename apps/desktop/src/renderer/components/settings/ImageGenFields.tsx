import { useState } from 'react';
import { DEFAULT_IMAGE_GEN_SETTINGS, VIDEO_LIMIT_MAX, VIDEO_TIMEOUT_MINUTES_MAX, clampVideoGenSettings, type AppSettings, type ImageGenSettings, type VideoGenSettings } from '@rp/shared';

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
      <VideoLimitFields settings={settings} patch={patch} />
    </>
  );
}

type VideoKey = Exclude<keyof VideoGenSettings, 'unlimited'>;
const VIDEO_MIN: Record<VideoKey, number> = { dailyLimit: 1, budgetMaxPerDay: 0, timeoutMinutes: 1 };
const VIDEO_MAX: Record<VideoKey, number> = { dailyLimit: VIDEO_LIMIT_MAX, budgetMaxPerDay: VIDEO_LIMIT_MAX, timeoutMinutes: VIDEO_TIMEOUT_MINUTES_MAX };

/**
 * `settings.videos`: how many clips `sdk.videos` may make a day per character (the main count),
 * and the most any budget a character.json declares (`videos.budgets`, e.g. a feed) may make.
 */
function VideoLimitFields({ settings, patch }: { settings: AppSettings; patch: (p: Partial<AppSettings>) => Promise<boolean> | void }) {
  const videos = clampVideoGenSettings(settings.videos);
  const [draft, setDraft] = useState<Partial<Record<VideoKey, string>>>({});
  const commit = (key: VideoKey) => {
    const value = draft[key];
    if (value === undefined) return;
    setDraft((d) => ({ ...d, [key]: undefined }));
    const n = Number(value);
    if (!Number.isFinite(n) || value.trim() === '') return;
    const next = clampVideoGenSettings({ ...videos, [key]: n });
    if (next[key] !== videos[key]) void patch({ videos: next });
  };
  const number = (key: VideoKey, label: string, hint: string) => (
    <div className="field">
      <label htmlFor={`videos-${key}`}>{label}</label>
      <input
        id={`videos-${key}`}
        type="number"
        min={VIDEO_MIN[key]}
        disabled={key !== 'timeoutMinutes' && videos.unlimited}
        max={VIDEO_MAX[key]}
        step={1}
        value={draft[key] ?? String(videos[key])}
        onChange={(e) => setDraft((d) => ({ ...d, [key]: e.target.value }))}
        onBlur={() => commit(key)}
        onKeyDown={(e) => e.key === 'Enter' && commit(key)}
      />
      <span className="field-hint">{hint}</span>
    </div>
  );
  return (
    <>
      <h3 style={{ marginTop: 18 }}>Videos</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        Clips (<code>sdk.videos</code>) are made by the same ComfyUI, one at a time. Each character has a daily count; a character can also declare named
        budgets (e.g. a feed) in its character.json, each with its own count, capped here.
      </p>
      <div className="field">
        <label className="check">
          <input id="videos-unlimited" type="checkbox" checked={videos.unlimited} onChange={(e) => void patch({ videos: { ...videos, unlimited: e.target.checked } })} />
          No daily limit
        </label>
        <span className="field-hint">Characters may make as many clips a day as they like (a budget that sets its own perDay keeps it). They still wait their turn on the GPU.</span>
      </div>
      <div className="field-grid">
        {number('dailyLimit', 'Clips per character a day', 'Clips made outside any budget, counted per character on the server\'s date (default 20).')}
        {number('budgetMaxPerDay', 'Most clips per budget a day', 'A budget makes the lower of what its character.json asks and this (default 12; 0 turns budgets off).')}
        {number('timeoutMinutes', 'Longest a clip may take, minutes', 'Counted from when ComfyUI starts on it; a clip that runs longer fails (default 15).')}
      </div>
    </>
  );
}
