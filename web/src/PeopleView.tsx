import { useState } from 'react';
import { openPublic } from './actions';
import { baseOf } from './api';
import { QuickLook, forgetPeeks, type LookItem } from './Peek';
import { People } from './People';
import { PictureDownload } from './PictureDownload';

export function PeopleView({ onError }: { onError: (message: string) => void }) {
  const [look, setLook] = useState<{ items: LookItem[]; index: number }>();
  const [dialog, setDialog] = useState<{ kind: 'download'; path: string }>();
  return <>
    <People onPreview={(paths, index) => {
      forgetPeeks();
      setLook({ items: paths.map((path) => ({ path, name: baseOf(path), isDir: false })), index });
    }} />
    {look && <QuickLook items={look.items} index={look.index}
      onIndex={(index) => setLook((l) => l && { ...l, index })} onClose={() => setLook(undefined)}
      onPathChange={(i, to) => setLook((l) => l && { ...l, items: l.items.map((it, n) => n === i ? { ...it, path: to, name: baseOf(to) } : it) })}
      onOpenTab={(it) => void openPublic(it.path).catch((err: Error) => onError(err.message))}
      onDownload={(it) => setDialog({ kind: 'download', path: it.path })} />}
    {dialog?.kind === 'download' && <PictureDownload path={dialog.path} onClose={() => setDialog(undefined)} />}
  </>;
}
