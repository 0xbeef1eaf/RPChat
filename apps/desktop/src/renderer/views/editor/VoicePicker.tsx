/**
 * The character's voice: the recording the server's Chatterbox voice clones it from, and the two
 * settings that decide how steady it sounds (`seed`, `temperature`). Speech is made on the server,
 * so there is nothing to preview here.
 */
import { useState } from 'react';
import type { CharacterVoice } from '@rp/shared';
import { api } from '../../api';
import { reportError } from '../../store/actions';

interface VoicePickerProps {
  projectKey: string;
  dir: string;
  voice: CharacterVoice | undefined;
  /** Patch the character draft (everything but the reference, which is written on disk by the picker). */
  onChange(patch: Partial<CharacterVoice>): void;
  /** A disk write returned a new project. */
  onProject(project: unknown): void;
}

export function VoicePicker({ projectKey, dir, voice, onChange, onProject }: VoicePickerProps) {
  const [busy, setBusy] = useState(false);

  const pick = async () => {
    setBusy(true);
    try {
      onProject(await api().editor.pickVoice(projectKey, dir));
    } catch (err) {
      reportError('Could not use that recording', err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="field" style={{ marginTop: 16 }}>
      <span className="field-label">Voice (sdk.voice.speak)</span>
      <span className="field-hint">The server speaks this character in the voice of the recording below.</span>

      <div className="expr-row" style={{ marginTop: 8 }}>
        <div className="item-text">
          <span className="item-title">{voice?.reference ?? 'No recording'}</span>
          <span className="item-sub mono">
            {voice?.reference ? 'Cloned from this file, which ships inside the pack.' : 'Pick a 16-bit PCM wav: 5 to 10 seconds of clean speech.'}
          </span>
        </div>
        <button type="button" className="btn btn-sm" onClick={pick} disabled={busy}>
          {busy ? 'Copying…' : voice?.reference ? 'Replace…' : 'Choose a recording…'}
        </button>
        {voice?.reference ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onChange({ reference: undefined })}>
            Clear
          </button>
        ) : null}
      </div>

      <div className="field-grid" style={{ marginTop: 8 }}>
        <div className="field">
          <label htmlFor="ch-voice-seed">Seed</label>
          <input id="ch-voice-seed" type="number" min={-1} step={1} value={voice?.seed ?? ''}
            onChange={(e) => onChange({ seed: e.target.value === '' ? undefined : Math.round(Number(e.target.value)) })} />
          <span className="field-hint">The same seed says a line the same way every time; -1 lets it vary.</span>
        </div>
        <div className="field">
          <label htmlFor="ch-voice-temp">Temperature</label>
          <input id="ch-voice-temp" type="number" min={0} max={2} step={0.05} value={voice?.temperature ?? ''}
            onChange={(e) => onChange({ temperature: e.target.value === '' ? undefined : Number(e.target.value) })} />
          <span className="field-hint">Default 0.8. Lower is steadier, higher more expressive.</span>
        </div>
      </div>
    </div>
  );
}
