import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { ApiError, api, formatAgo, formatSize, formatWhen } from './api';
import { ConfirmModal } from './Dialogs';
import { I } from './Icons';
import { Modal, CopyField } from './Modals';

interface Person {
  id: string;
  name: string;
  owner: boolean;
  createdAt: number | null;
  disabled: boolean;
  passkeys: number;
  lastSeen: number | null;
  bytes: number;
  invitePending: number | null;
}

interface InviteInfo {
  name: string;
  url: string;
  expiresAt: number;
  replaces: boolean;
}

function InviteModal({ info, onClose }: { info: InviteInfo; onClose: () => void }) {
  return (
    <Modal title={info.replaces ? `New sign-up link for ${info.name}` : `${info.name} is added`} onClose={onClose}>
      <p className="muted modal-body">
        {info.replaces
          ? `Send this link to ${info.name}. Their old passkeys keep working until they finish with the new one, then the old ones stop.`
          : `Send this link to ${info.name}. They open it, create a passkey, and they have their own private space.`}{' '}
        It works once and expires {formatWhen(info.expiresAt)}.
      </p>
      <CopyField value={info.url} />
      <div className="modal-actions">
        <button className="ghost" onClick={onClose}>
          Done
        </button>
      </div>
    </Modal>
  );
}

function DeleteModal({ person, onClose, onDone }: { person: Person; onClose: () => void; onDone: () => void }) {
  const [typed, setTyped] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const ok = typed.trim().toLowerCase() === person.name.toLowerCase();
  const go = async (e: FormEvent) => {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    try {
      await api('DELETE', `/api/users/${person.id}?confirm=${encodeURIComponent(person.name)}`);
      onDone();
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal title={`Delete ${person.name}?`} onClose={onClose}>
      <form onSubmit={(e) => void go(e)}>
        <p className="muted modal-body">
          This permanently erases {person.name}’s files ({formatSize(person.bytes)}), links and history, and signs them out everywhere. There is no undo and no trash for this.
        </p>
        <p className="muted modal-body">
          Type <strong>{person.name}</strong> to confirm.
        </p>
        <input autoFocus value={typed} onChange={(e) => setTyped(e.target.value)} aria-label="Type their name to confirm" />
        {error && <div className="error">{error}</div>}
        <div className="modal-actions">
          <button type="button" className="ghost" onClick={onClose}>
            Cancel
          </button>
          <button className="danger" disabled={!ok || busy}>
            Delete forever
          </button>
        </div>
      </form>
    </Modal>
  );
}

export function UsersView({ onExpired, notify }: { onExpired: () => void; notify: (text: string, tone?: 'ok' | 'error') => void }) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<InviteInfo | null>(null);
  const [deleting, setDeleting] = useState<Person | null>(null);
  const [disabling, setDisabling] = useState<Person | null>(null);
  const [reinviting, setReinviting] = useState<Person | null>(null);

  const load = useCallback(async () => {
    try {
      setPeople((await api<{ users: Person[] }>('GET', '/api/users')).users);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) return onExpired();
      setError((err as Error).message);
    }
  }, [onExpired]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = async (fn: () => Promise<void>) => {
    setError('');
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message);
    }
    await load();
  };

  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    await run(async () => {
      const r = await api<{ user: Person; inviteUrl: string; expiresAt: number }>('POST', '/api/users', { name: name.trim() });
      setName('');
      setInvite({ name: r.user.name, url: r.inviteUrl, expiresAt: r.expiresAt, replaces: false });
    });
    setBusy(false);
  };

  const sendInvite = (p: Person) =>
    run(async () => {
      const r = await api<{ inviteUrl: string; expiresAt: number; replaces: boolean }>('POST', `/api/users/${p.id}/invite`);
      setInvite({ name: p.name, url: r.inviteUrl, expiresAt: r.expiresAt, replaces: r.replaces });
    });

  const setDisabled = (p: Person, disabled: boolean) =>
    run(async () => {
      await api('POST', `/api/users/${p.id}/disabled`, { disabled });
      notify(disabled ? `${p.name} is switched off.` : `${p.name} can sign in again.`, 'ok');
    });

  const status = (p: Person) =>
    p.disabled ? (
      <span className="badge off">Switched off</span>
    ) : p.invitePending && p.passkeys === 0 ? (
      <span className="badge warn">Waiting to sign up</span>
    ) : (
      <span className="badge on">Active</span>
    );

  return (
    <>
      {error && <div className="error banner">{error}</div>}
      <h2 className="section">People</h2>
      <p className="muted lead">
        Everyone has their own private space with the same features you have. You can add, switch off, re-invite or remove people, but you can never see their files, links or history.
      </p>
      <div className="panel list">
        {!people && <div className="empty muted">Loading…</div>}
        {people?.map((p) => (
          <div className="item person" key={p.id}>
            <span className="avatar" aria-hidden="true">
              {p.name.slice(0, 1).toUpperCase()}
            </span>
            <span className="name">
              {p.name}
              {p.owner && <span className="muted"> · that’s you</span>}
              <span className="muted tiny block">
                {p.owner ? 'Administrator' : `${p.passkeys} passkey${p.passkeys === 1 ? '' : 's'}`} · {formatSize(p.bytes)} stored
                {p.lastSeen ? ` · last in ${formatAgo(p.lastSeen)}` : p.owner ? '' : ' · hasn’t signed in yet'}
              </span>
            </span>
            {!p.owner && status(p)}
            {!p.owner && (
              <span className="row-actions always">
                <button className="btn ghost small" onClick={() => (p.passkeys > 0 ? setReinviting(p) : void sendInvite(p))}>
                  {p.passkeys > 0 ? 'Re-invite' : 'New link'}
                </button>
                <button className="btn ghost small" onClick={() => (p.disabled ? void setDisabled(p, false) : setDisabling(p))}>
                  {p.disabled ? 'Switch on' : 'Switch off'}
                </button>
                <button className="danger small icon-only" aria-label={`Delete ${p.name}`} title="Delete person" onClick={() => setDeleting(p)}>
                  <I.trash size={18} />
                </button>
              </span>
            )}
          </div>
        ))}
      </div>

      <h2 className="section">Add someone</h2>
      <form className="passkey-add" onSubmit={(e) => void add(e)}>
        <input value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Their name" aria-label="Their name" />
        <button className="primary icon-text" disabled={busy || !name.trim()}>
          <I.plus size={18} /> Add and get link
        </button>
      </form>
      <p className="muted tiny">They sign in with their own passkey only. If they lose their device, use Re-invite to give them a fresh link.</p>

      {invite && <InviteModal info={invite} onClose={() => setInvite(null)} />}
      {deleting && (
        <DeleteModal
          person={deleting}
          onClose={() => setDeleting(null)}
          onDone={() => {
            notify(`${deleting.name} was deleted.`, 'ok');
            setDeleting(null);
            void load();
          }}
        />
      )}
      {disabling && (
        <ConfirmModal
          title={`Switch off ${disabling.name}?`}
          confirm="Switch off"
          danger
          onClose={() => setDisabling(null)}
          onConfirm={() => {
            const p = disabling;
            setDisabling(null);
            void setDisabled(p, true);
          }}
        >
          They are signed out right away and their share links stop working. Nothing is deleted, and you can switch them back on any time.
        </ConfirmModal>
      )}
      {reinviting && (
        <ConfirmModal
          title={`Re-invite ${reinviting.name}?`}
          confirm="Make a new link"
          onClose={() => setReinviting(null)}
          onConfirm={() => {
            const p = reinviting;
            setReinviting(null);
            void sendInvite(p);
          }}
        >
          Use this when they lost their device. Once they sign up with the new link, their old passkeys stop working. Their files stay exactly as they are.
        </ConfirmModal>
      )}
    </>
  );
}
