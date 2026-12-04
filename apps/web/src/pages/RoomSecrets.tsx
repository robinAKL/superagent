import { useState } from 'react';
import { api } from '../api';
import { useT, type Dict } from '../i18n';
import { Icon } from '../components/Icon';

/**
 * Sealed credentials in the command room (server: room/secrets.ts). A digital employee that needs an account and
 * password, an API key or a verification code says so in the chat, and its message carries an input card with exactly
 * the fields it needs. The person who gave the work fills them in right there and confirms.
 *
 * The value is typed here and sent once. It is never shown again, not even to the person who typed it: once sent
 * the card reads "••••••••". Only the employee it was given to can use it, on its Link computer.
 */
const TEXT = {
  en: {
    kind_login: 'Account and password', kind_password: 'Password', kind_token: 'API key / token', kind_code: 'Verification code', kind_other: 'Secret',
    asked: '{who} needs: {label}',
    account: 'Account', secret: 'Password', key: 'Key or token', code: 'Code', value: 'Value',
    submit: 'Confirm', sending: 'Sending…', revoke: 'Take back', decline: 'Not providing',
    requested: 'Waiting for you to fill in', waitingOther: 'Waiting for the person who gave the task', provided: 'Sealed', revoked: 'Taken back', expired: 'Expired',
    sealedHint: 'Encrypted. Only {who} can use it while working; nobody, you included, can read it here.',
    fieldHint: 'Not shown in the conversation and not saved by this browser.',
    failed: 'Could not send it. Try again.', taken: 'Someone already filled this in.',
    show: 'Show', hide: 'Hide', expires: 'Usable until {when}',
  },
  zh: {
    kind_login: '账号密码', kind_password: '密码', kind_token: '密钥 / Token', kind_code: '验证码', kind_other: '密文',
    asked: '{who} 需要：{label}',
    account: '账号', secret: '密码', key: '密钥或 Token', code: '验证码', value: '内容',
    submit: '确认', sending: '正在发送…', revoke: '撤回', decline: '不提供',
    requested: '等你填写', waitingOther: '等派活的人填写', provided: '已加密', revoked: '已撤回', expired: '已过期',
    sealedHint: '已加密。只有 {who} 在执行任务时能用，任何人（包括你）在这里都看不到内容。',
    fieldHint: '不会显示在对话里，浏览器也不会记住。',
    failed: '没有发送成功，请再试一次。', taken: '已经有人填写过了。',
    show: '显示', hide: '隐藏', expires: '{when} 前可用',
  },
} satisfies Dict<string>;

export type SecretKind = 'login' | 'password' | 'token' | 'code' | 'other';

export interface RoomSecret {
  id: string;
  roomId: string;
  employeeId: string;
  taskId: string | null;
  label: string;
  kind: SecretKind;
  note: string | null;
  requestedBy: 'employee' | 'person';
  status: 'requested' | 'provided' | 'revoked' | 'expired';
  usernameHint: string | null;
  messageId: string | null;
  expiresAt: string;
  canProvide: boolean;
  canRevoke: boolean;
}

/** The room's sealed cards (GET /api/v1/room/secrets), or null when they could not be read. */
export async function loadRoomSecrets(roomId: string): Promise<RoomSecret[] | null> {
  const res = await api<{ secrets?: RoomSecret[] }>(`/api/v1/room/secrets?roomId=${encodeURIComponent(roomId)}`).catch(() => null);
  return res?.status === 200 && Array.isArray(res.body.secrets) ? res.body.secrets : null;
}

/** A field for a secret value: hidden while typed, with a show/hide toggle, never remembered by the browser. */
function SealedInput({ id, label, value, onChange, kind }: { id: string; label: string; value: string; onChange: (value: string) => void; kind: SecretKind }) {
  const t = useT(TEXT);
  const [shown, setShown] = useState(false);
  return (
    <label className="room-secret-field" htmlFor={id}>
      <span>{label}</span>
      <span className="room-secret-input">
        <input id={id} type={shown ? 'text' : 'password'} value={value} autoComplete={kind === 'code' ? 'one-time-code' : 'new-password'}
          spellCheck={false} autoCapitalize="off" autoCorrect="off" data-sealed onChange={(event) => onChange(event.target.value)} />
        <button type="button" className="exec-link" onClick={() => setShown((open) => !open)}>{shown ? t('hide') : t('show')}</button>
      </span>
    </label>
  );
}

function valueLabel(kind: SecretKind, t: (key: 'secret' | 'key' | 'code' | 'value') => string): string {
  return kind === 'login' || kind === 'password' ? t('secret') : kind === 'token' ? t('key') : kind === 'code' ? t('code') : t('value');
}

/** The employee's input card in the chat: the fields it asked for, or, once confirmed, only dots. */
export function SecretCard({ secret, employee, onChanged }: { secret: RoomSecret; employee: string; onChanged: () => void }) {
  const t = useT(TEXT);
  const [username, setUsername] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const who = `@${employee}`;
  const open = secret.status === 'requested';
  const ready = value !== '' && (secret.kind !== 'login' || username.trim() !== '');

  async function provide() {
    if (!ready || busy) return;
    setBusy(true);
    setError('');
    const res = await api(`/api/v1/room/secrets/${encodeURIComponent(secret.id)}/provide`, {
      method: 'POST', body: JSON.stringify({ value, ...(secret.kind === 'login' ? { username: username.trim() } : {}) }),
    }).catch(() => null);
    setBusy(false);
    if (res?.status === 200) {
      // Gone from this page as soon as it is sent.
      setValue('');
      setUsername('');
      onChanged();
    } else setError(res?.status === 409 ? t('taken') : t('failed'));
  }

  async function takeBack() {
    setBusy(true);
    await api(`/api/v1/room/secrets/${encodeURIComponent(secret.id)}/revoke`, { method: 'POST', body: '{}' }).catch(() => null);
    setBusy(false);
    onChanged();
  }

  const kindLabel = t(`kind_${secret.kind}` as 'kind_login');
  return (
    <div className="room-secret-card" data-secret={secret.id} data-status={secret.status}>
      <div className="room-secret-head">
        <span className="room-secret-icon" aria-hidden="true"><Icon name="lock" size={16} /></span>
        <span className="room-secret-title">
          <strong>{t('asked', { who, label: secret.label })}</strong>
          <small>{kindLabel}{secret.note ? ` · ${secret.note}` : ''}</small>
        </span>
        <span className="room-secret-state">{open ? (secret.canProvide ? t('requested') : t('waitingOther')) : t(secret.status)}</span>
      </div>
      {open && secret.canProvide ? (
        <div className="room-secret-form">
          {secret.kind === 'login' ? (
            <label className="room-secret-field" htmlFor={`secret-user-${secret.id}`}>
              <span>{t('account')}</span>
              <input id={`secret-user-${secret.id}`} value={username} autoComplete="off" spellCheck={false} autoCapitalize="off"
                onChange={(event) => setUsername(event.target.value)} />
            </label>
          ) : null}
          <SealedInput id={`secret-value-${secret.id}`} label={valueLabel(secret.kind, t)} value={value} onChange={setValue} kind={secret.kind} />
          <div className="room-secret-actions">
            <small>{t('fieldHint')}</small>
            <button type="button" className="exec-action" disabled={busy} onClick={() => void takeBack()}>{t('decline')}</button>
            <button type="button" className="exec-action room-secret-send" disabled={!ready || busy} onClick={() => void provide()}>
              <Icon name="lock" size={14} />{busy ? t('sending') : t('submit')}
            </button>
          </div>
          {error ? <p className="warn" role="alert">{error}</p> : null}
        </div>
      ) : null}
      {secret.status === 'provided' ? (
        <div className="room-secret-sealed">
          <dl>
            {secret.usernameHint ? <><dt>{t('account')}</dt><dd>{secret.usernameHint}</dd></> : null}
            <dt>{valueLabel(secret.kind, t)}</dt><dd className="room-secret-dots" aria-label={t('provided')}>••••••••</dd>
          </dl>
          <small>{t('sealedHint', { who })} {t('expires', { when: new Date(secret.expiresAt).toLocaleString() })}</small>
          {secret.canRevoke ? <button type="button" className="exec-link" disabled={busy} onClick={() => void takeBack()}>{t('revoke')}</button> : null}
        </div>
      ) : null}
    </div>
  );
}
