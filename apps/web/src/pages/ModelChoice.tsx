import { useEffect, useState } from 'react';
import { api } from '../api';
import { useT, type Dict } from '../i18n';
import { agentLabel, type LinkDevice } from './link-devices';

const TEXT = {
  en: {
    label: 'Model', placeholder: 'Client default', save: 'Save', saving: 'Saving…', clear: 'Use default',
    saved: 'Saved. Its next message runs on {model}.', cleared: 'Back to {client}’s default model.',
    invalid: 'Use the model name the client knows, e.g. {example}.', failed: 'Could not save the model. Try again.',
    hint: 'Any model name {client} accepts; it applies from the next message.',
  },
  zh: {
    label: '模型', placeholder: '客户端默认', save: '保存', saving: '正在保存…', clear: '用默认',
    saved: '已保存。下一条消息起用 {model}。', cleared: '已改回 {client} 的默认模型。',
    invalid: '请填客户端认得的模型名，比如 {example}。', failed: '没能保存模型，请重试。',
    hint: '填 {client} 支持的任意模型名，从下一条消息开始生效。',
  },
} satisfies Dict<string>;

/** Suggestions only: the field takes any name the client accepts. */
const SUGGESTED: Record<string, string[]> = {
  'claude-code': ['opus', 'sonnet', 'haiku', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-fable-5-2'],
  codex: ['gpt-6', 'gpt-6.3', 'gpt-6-codex'],
};
const MODEL_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,79}$/;

/** The model a digital employee's client runs on this computer; empty: the client's own default. */
export function ModelChoice({ device, employeeId, onChanged }: { device: LinkDevice; employeeId: string; onChanged: () => void }) {
  const t = useT(TEXT);
  const projectId = (device.capabilities.roomAssignments ?? []).find((binding) => binding.employeeId === employeeId)?.projectId;
  const agent = device.capabilities.projects?.find((project) => project.id === projectId)?.agent ?? '';
  const stored = device.capabilities.permissions?.[employeeId]?.model ?? '';
  const [value, setValue] = useState(stored);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ text: string; error: boolean } | null>(null);
  useEffect(() => setValue(stored), [stored]);
  const suggestions = SUGGESTED[agent] ?? [];
  const client = agentLabel(agent);

  async function save(model: string) {
    if (model && !MODEL_NAME.test(model)) { setNote({ text: t('invalid').replace('{example}', suggestions[0] ?? 'gpt-6'), error: true }); return; }
    setBusy(true);
    setNote(null);
    const res = await api(`/api/v1/workers/${encodeURIComponent(device.id)}/permissions`, {
      method: 'POST', body: JSON.stringify({ employeeId, model: model || null }),
    }).catch(() => null);
    setBusy(false);
    if (!res || res.status !== 200) { setNote({ text: t(res?.status === 400 ? 'invalid' : 'failed').replace('{example}', suggestions[0] ?? 'gpt-6'), error: true }); return; }
    setValue(model);
    setNote({ text: model ? t('saved').replace('{model}', model) : t('cleared').replace('{client}', client), error: false });
    onChanged();
  }

  const trimmed = value.trim();
  const listId = `models-${device.id}-${employeeId}`;
  return (
    <div className="client-switch" data-model-choice={employeeId}>
      <label className="field"><span>{t('label')}</span>
        <input value={value} list={listId} placeholder={t('placeholder')} maxLength={80} disabled={busy} spellCheck={false}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter' && trimmed !== stored) void save(trimmed); }} />
        <datalist id={listId}>{suggestions.map((name) => <option key={name} value={name} />)}</datalist>
      </label>
      <button type="button" className="btn" disabled={busy || trimmed === stored} onClick={() => void save(trimmed)}>{busy ? t('saving') : t('save')}</button>
      {stored ? <button type="button" className="btn ghost" disabled={busy} onClick={() => void save('')}>{t('clear')}</button> : null}
      <p className="helper">{t('hint').replace('{client}', client)}</p>
      {note ? <p className={note.error ? 'warn' : 'helper'} role={note.error ? 'alert' : 'status'}>{note.text}</p> : null}
    </div>
  );
}
