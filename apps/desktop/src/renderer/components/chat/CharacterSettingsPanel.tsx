import { useMemo, useState } from 'react';
import type { CapabilityInfo } from '@rp/shared';
import { characterFunctionAllowed, functionAllowed, functionKey, isAlwaysAvailableModule, moduleAllowState } from '@rp/shared';
import { api } from '../../api';
import { reportError } from '../../store/actions';
import { update, useAppState } from '../../store/store';
import { Toggle } from '../common/Toggle';

interface CharacterSettingsPanelProps {
  characterRef: string;
  characterName: string;
  onClose: () => void;
}

/** Per-character permissions panel inside a conversation: decides which SDK capabilities this character may use. */
export function CharacterSettingsPanel({ characterRef, characterName, onClose }: CharacterSettingsPanelProps) {
  const caps = useAppState((s) => s.capabilities);
  const settings = useAppState((s) => s.settings);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);

  const globalAllow = settings?.permissions?.functionAllow ?? {};
  const allCharAllow = settings?.permissions?.characterAllow ?? {};
  const charAllow = allCharAllow[characterRef] ?? {};

  const modules = useMemo(() => caps.filter((c) => !isAlwaysAvailableModule(c.id)), [caps]);

  const writeCharAllow = async (nextCharMap: Record<string, boolean>) => {
    if (!settings) return;
    setBusy(true);
    try {
      const nextAll = { ...allCharAllow };
      if (Object.keys(nextCharMap).length === 0) delete nextAll[characterRef];
      else nextAll[characterRef] = nextCharMap;
      const saved = await api().settings.update({
        permissions: {
          functionAllow: globalAllow,
          characterAllow: nextAll,
        },
      });
      update((s) => ({ ...s, settings: saved }));
    } catch (err) {
      reportError('Could not save character permissions', err);
    } finally {
      setBusy(false);
    }
  };

  const setModule = (c: CapabilityInfo, allowed: boolean) => {
    const next = { ...charAllow };
    for (const m of c.methods) delete next[functionKey(c.id, m.name)];
    if (allowed) delete next[c.id];
    else next[c.id] = false;
    void writeCharAllow(next);
  };

  const setFunction = (c: CapabilityInfo, method: string, allowed: boolean) => {
    const next = { ...charAllow };
    const key = functionKey(c.id, method);
    if (allowed === (next[c.id] !== false)) delete next[key];
    else next[key] = allowed;
    void writeCharAllow(next);
  };

  const hasOverrides = Object.keys(charAllow).length > 0;

  return (
    <div className="session-panel">
      <div className="session-panel-inner">
        <div className="row">
          <h3 className="grow">{characterName}’s permissions</h3>
          {hasOverrides ? (
            <button type="button" className="btn btn-sm btn-ghost" disabled={busy} onClick={() => void writeCharAllow({})}>
              Reset to defaults
            </button>
          ) : null}
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        </div>
        <p className="muted small" style={{ margin: '0 0 10px' }}>
          Choose which capabilities <strong>{characterName}</strong> is allowed to use. Global restrictions in Settings → Permissions still apply.
        </p>
        <div className="cap-list" style={{ maxHeight: 320, overflowY: 'auto' }}>
          {modules.map((c) => {
            const names = c.methods.map((m) => m.name);
            const globalState = moduleAllowState(globalAllow, c.id, names);
            const globallyOff = globalState === 'none';
            const effectiveOnCount = names.filter((n) => characterFunctionAllowed(settings?.permissions, characterRef, c.id, n)).length;
            const effectiveAny = names.length === 0 ? !globallyOff && charAllow[c.id] !== false : effectiveOnCount > 0;
            const expanded = open[c.id] === true;
            return (
              <div key={c.id} className="stack" style={{ gap: 2 }}>
                <div className="cap-row">
                  <div className="item-text">
                    <span className="item-title">
                      {c.title} <span className="muted mono small">sdk.{c.id}</span>
                      {globallyOff ? (
                        <span className="badge badge-warning" style={{ marginLeft: 6 }} title="Disabled for every character in Settings → Permissions">
                          off globally
                        </span>
                      ) : effectiveOnCount === 0 && names.length > 0 ? (
                        <span className="badge badge-warning" style={{ marginLeft: 6 }}>
                          off
                        </span>
                      ) : effectiveOnCount < names.length ? (
                        <span className="badge badge-warning" style={{ marginLeft: 6 }}>
                          {names.length - effectiveOnCount} of {names.length} off
                        </span>
                      ) : null}
                    </span>
                    <span className="item-sub">{c.summary}</span>
                  </div>
                  {names.length > 0 ? (
                    <button type="button" className="ghost small" aria-expanded={expanded} onClick={() => setOpen((o) => ({ ...o, [c.id]: !o[c.id] }))}>
                      {expanded ? 'Hide' : `${names.length} fn`}
                    </button>
                  ) : null}
                  <Toggle
                    checked={effectiveAny}
                    disabled={busy || globallyOff}
                    aria-label={`Allow ${c.title} for ${characterName}`}
                    onChange={(v) => setModule(c, v)}
                  />
                </div>
                {expanded
                  ? c.methods.map((m) => {
                      const fnGloballyOff = !functionAllowed(globalAllow, c.id, m.name);
                      const on = characterFunctionAllowed(settings?.permissions, characterRef, c.id, m.name);
                      return (
                        <div key={m.name} className="cap-row" style={{ paddingLeft: 24 }}>
                          <div className="item-text">
                            <span className="item-title mono small">
                              sdk.{c.id}.{m.name}
                              {fnGloballyOff ? (
                                <span className="badge badge-warning" style={{ marginLeft: 6 }}>
                                  off globally
                                </span>
                              ) : null}
                            </span>
                            <span className="item-sub">{m.description}</span>
                          </div>
                          <Toggle
                            checked={on}
                            disabled={busy || fnGloballyOff}
                            aria-label={`Allow sdk.${c.id}.${m.name} for ${characterName}`}
                            onChange={(v) => setFunction(c, m.name, v)}
                          />
                        </div>
                      );
                    })
                  : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
