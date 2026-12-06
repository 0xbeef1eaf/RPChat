import { cancelCliInstall, confirmCliInstall } from '../../store/actions';
import { useAppState } from '../../store/store';
import { InspectModal } from './InspectModal';

/**
 * `rpchat --install-pack` with a pack that is new or brings different characters: the same Install
 * dialog as Packs → Install, over whatever view is open.
 */
export function CliInstallModal() {
  const pending = useAppState((s) => s.cliInstall);
  if (!pending) return null;
  return <InspectModal key={pending.sourcePath} sourcePath={pending.sourcePath} inspection={pending.inspection} onConfirm={confirmCliInstall} onCancel={cancelCliInstall} />;
}
