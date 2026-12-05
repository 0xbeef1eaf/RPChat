import { useState } from 'react';
import {
  DEFAULT_VISION_SETTINGS,
  VISION_MAX_IMAGE_PX_MAX,
  VISION_MAX_IMAGE_PX_MIN,
  clampVisionMaxImagePx,
  isLocalProvider,
  type AppSettings,
  type ProviderConfig,
  type VisionSettings,
} from '@rp/shared';
import { supportsVision } from '../../lib/tagging';

/** What the chosen model is, in one line: whether it can see, and whether pictures leave the machine. */
function providerNote(config: ProviderConfig | undefined, localOnly: boolean, dedicated: boolean): string {
  if (!config) return dedicated ? 'That provider no longer exists; pick another.' : 'No provider is configured yet.';
  const sees = config.kind === 'mock' || supportsVision(config);
  const local = isLocalProvider(config);
  if (!sees) return `${config.label} is not marked "supports vision": image questions will fail until you enable it for that provider or pick another.`;
  if (localOnly && !local) return `${config.label} is not on this machine or your network, so with "local only" on every image question is refused.`;
  return local ? `${config.label} runs locally: pictures stay on this machine or your network.` : `${config.label} is a cloud service: pictures are sent to it.`;
}

/**
 * `settings.vision`: which model looks at pictures for `sdk.vision.look` and `sdk.screen.look`,
 * whether it has to be local, and how large the pictures it is sent may be.
 */
export function VisionFields({ settings, patch }: { settings: AppSettings; patch: (p: Partial<AppSettings>) => Promise<boolean> | void }) {
  const vision: VisionSettings = { ...DEFAULT_VISION_SETTINGS, ...settings.vision };
  const [model, setModel] = useState(vision.model ?? '');
  const [size, setSize] = useState<string | null>(null);
  const patchVision = (p: Partial<VisionSettings>) => void patch({ vision: { ...vision, ...p } });
  const dedicated = vision.providerId !== undefined && vision.providerId.length > 0;
  const chosen = dedicated ? settings.providers.find((p) => p.id === vision.providerId) : settings.providers.find((p) => p.id === settings.defaultProviderId) ?? (settings.providers.length === 1 ? settings.providers[0] : undefined);
  const commitModel = () => {
    const next = model.trim();
    if (next !== (vision.model ?? '')) patchVision({ model: next.length > 0 ? next : undefined });
  };
  const commitSize = () => {
    if (size === null) return;
    const next = clampVisionMaxImagePx(Number(size));
    setSize(null);
    if (next !== vision.maxImagePx) patchVision({ maxImagePx: next });
  };
  return (
    <>
      <h3 style={{ marginTop: 18 }}>Vision</h3>
      <p className="muted" style={{ marginTop: 0 }}>
        The model that looks at pictures for characters (<code>sdk.vision</code>, and screenshots for <code>sdk.screen.look</code>).
      </p>
      <div className="field-grid">
        <div className="field">
          <label htmlFor="vision-provider">Vision provider</label>
          <select id="vision-provider" value={vision.providerId ?? ''} onChange={(e) => patchVision({ providerId: e.target.value || undefined, model: undefined })}>
            <option value="">The session's provider</option>
            {settings.providers.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
                {p.kind !== 'mock' && !supportsVision(p) ? ' (no vision)' : ''}
                {isLocalProvider(p) ? ' · local' : ''}
              </option>
            ))}
          </select>
          <span className="field-hint">{providerNote(chosen, vision.localOnly, dedicated)}</span>
        </div>
        <div className="field">
          <label htmlFor="vision-model">Vision model</label>
          <input
            id="vision-model"
            type="text"
            value={model}
            placeholder={dedicated ? chosen?.model || 'the provider’s default model' : 'the session’s model'}
            disabled={!dedicated}
            onChange={(e) => setModel(e.target.value)}
            onBlur={commitModel}
            onKeyDown={(e) => e.key === 'Enter' && commitModel()}
          />
          <span className="field-hint">Empty uses the provider's default model, e.g. a local qwen2.5vl:7b or qwen3-vl:8b on Ollama.</span>
        </div>
        <div className="field">
          <span className="field-label">Local only</span>
          <label className="check">
            <input type="checkbox" checked={vision.localOnly} onChange={(e) => patchVision({ localOnly: e.target.checked })} />
            Never send pictures to a cloud model
          </label>
          <span className="field-hint">Only a provider on this machine or your local network (localhost, a private address, a .local name) may look; anything else is refused before a picture is sent.</span>
        </div>
        <div className="field">
          <label htmlFor="vision-max-size">Max image size (px)</label>
          <input
            id="vision-max-size"
            type="number"
            min={VISION_MAX_IMAGE_PX_MIN}
            max={VISION_MAX_IMAGE_PX_MAX}
            step={64}
            value={size ?? String(vision.maxImagePx)}
            onChange={(e) => setSize(e.target.value)}
            onBlur={commitSize}
            onKeyDown={(e) => e.key === 'Enter' && commitSize()}
          />
          <span className="field-hint">
            Longest side of every picture sent ({VISION_MAX_IMAGE_PX_MIN}–{VISION_MAX_IMAGE_PX_MAX}, default {DEFAULT_VISION_SETTINGS.maxImagePx}). Lower is faster on a small GPU; higher reads small text better. Larger pictures are scaled down, never up.
          </span>
        </div>
      </div>
    </>
  );
}
