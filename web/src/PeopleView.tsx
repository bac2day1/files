import { useState } from 'react';
import { openPublic } from './actions';
import { baseOf } from './api';
import { QuickLook, forgetPeeks, type LookItem } from './Peek';
import { People } from './People';
import { PhotoTools, PictureDownload } from './PhotoTools';

export function PeopleView({ onError }: { onError: (message: string) => void }) {
  const [look, setLook] = useState<{ items: LookItem[]; index: number }>();
  const [dialog, setDialog] = useState<{ kind: 'download' | 'enhance'; path: string }>();
  return <>
    <People onPreview={(paths, index) => {
      forgetPeeks();
      setLook({ items: paths.map((path) => ({ path, name: baseOf(path), isDir: false })), index });
    }} />
    {look && <QuickLook items={look.items} index={look.index}
      onIndex={(index) => setLook({ ...look, index })} onClose={() => setLook(undefined)}
      onOpenTab={(it) => void openPublic(it.path).catch((err: Error) => onError(err.message))}
      onDownload={(it) => setDialog({ kind: 'download', path: it.path })}
      onPhoto={(it) => setDialog({ kind: 'enhance', path: it.path })} />}
    {dialog?.kind === 'download' && <PictureDownload path={dialog.path} onClose={() => setDialog(undefined)} />}
    {dialog?.kind === 'enhance' && <PhotoTools paths={[dialog.path]} onClose={() => setDialog(undefined)} onChanged={() => setLook(undefined)} />}
  </>;
}
