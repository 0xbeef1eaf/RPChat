import { useState } from 'react';
import type { PackInspection } from '@rp/shared';
import { EmptyState } from '../components/common/EmptyState';
import { ConfirmDialog } from '../components/common/Modal';
import { InspectModal } from '../components/packs/InspectModal';
import { PackCard } from '../components/packs/PackCard';
import { installPackFromPath, pickAndInspectPack, resetCharacterState, setPackEnabled, uninstallPack } from '../store/actions';
import { useAppState } from '../store/store';

export function PacksView() {
  const packs = useAppState((s) => s.packs);
  const canInstall = useAppState((s) => s.restrictions.allowPackInstall);
  const canRemove = useAppState((s) => s.restrictions.allowPackRemove);
  // Resetting a character wipes its state, memories and event subscriptions; main refuses it unless all three are allowed.
  const canReset = useAppState((s) => s.restrictions.allowResetState && s.restrictions.allowDeleteMemories && s.restrictions.allowRemoveEvents);
  const [pendingReset, setPendingReset] = useState<{ ref: string; name: string } | null>(null);
  const [pendingUninstall, setPendingUninstall] = useState<string | null>(null);
  const [installing, setInstalling] = useState(false);
  const [pending, setPending] = useState<{ sourcePath: string; inspection: PackInspection } | null>(null);

  const target = packs.find((p) => p.packId === pendingUninstall);

  const install = async (kind: 'file' | 'directory') => {
    setInstalling(true);
    const picked = await pickAndInspectPack(kind);
    setInstalling(false);
    if (picked) setPending(picked);
  };

  const confirmInstall = async () => {
    if (!pending) return;
    if (await installPackFromPath(pending.sourcePath)) setPending(null);
  };

  // The policy can freeze the pack store; main refuses `packs.install` then, so offer nothing.
  const installButtons = canInstall ? (
    <>
      <button type="button" className="btn btn-primary" disabled={installing} onClick={() => install('file')}>
        Install .rppack…
      </button>
      <button type="button" className="btn" disabled={installing} onClick={() => install('directory')}>
        Install from folder…
      </button>
    </>
  ) : null;

  return (
    <div className="view">
      <div className="view-header">
        <h1>Packs</h1>
        <div className="row">{installButtons}</div>
      </div>
      {packs.length === 0 ? (
        <EmptyState title="No packs installed" actions={installButtons}>
          {canInstall ? (
            <>
              A pack bundles a character with its persona, media and optional behaviour scripts. Install a <code>.rppack</code>{' '}
              file or point at an unpacked pack folder (one that contains <code>pack.json</code>). What characters may do on this PC is set
              once for all of them under Settings → Permissions.
            </>
          ) : (
            <>Installing packs is disabled by the system policy on this machine. Ask whoever manages it to add one.</>
          )}
        </EmptyState>
      ) : (
        <div className="pack-grid">
          {packs.map((p) => (
            <PackCard
              key={p.packId}
              pack={p}
              onUninstall={canRemove ? () => setPendingUninstall(p.packId) : undefined}
              onSetEnabled={canRemove ? (enabled) => void setPackEnabled(p.packId, enabled) : undefined}
              onResetCharacter={canReset ? setPendingReset : undefined}
            />
          ))}
        </div>
      )}
      {pending ? (
        <InspectModal
          sourcePath={pending.sourcePath}
          inspection={pending.inspection}
          onConfirm={confirmInstall}
          onCancel={() => setPending(null)}
        />
      ) : null}
      {pendingReset ? (
        <ConfirmDialog
          title={`Reset ${pendingReset.name}?`}
          message="Starts the character over: everything it remembers (long-term memories and the state its scripts keep, including mood and routine), its pending timers and event handlers are erased. The chat messages and the pack stay. This cannot be undone."
          confirmLabel="Reset"
          danger
          onCancel={() => setPendingReset(null)}
          onConfirm={() => {
            const character = pendingReset;
            setPendingReset(null);
            void resetCharacterState(character.ref, character.name);
          }}
        />
      ) : null}
      {target ? (
        <ConfirmDialog
          title={`Uninstall ${target.manifest.name}?`}
          message="The pack files are removed. Sessions with its characters stay but can no longer be continued. Permissions are app-wide (Settings → Permissions) and are not affected."
          confirmLabel="Uninstall"
          danger
          onCancel={() => setPendingUninstall(null)}
          onConfirm={() => {
            setPendingUninstall(null);
            void uninstallPack(target.packId);
          }}
        />
      ) : null}
    </div>
  );
}
