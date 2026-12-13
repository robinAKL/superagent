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
    listed: 'The models {client} offers your account on this computer; it applies from the next message.',
    unlisted: 'Upgrade Link on this computer to choose from the models your account can use.',
    defaultOption: 'Client default', defaultMarked: '{label} (default)', gone: '{model} (no longer offered)',
  },
  zh: {
    label: '模型', placeholder: '客户端默认', save: '保存', saving: '正在保存…', clear: '用默认',
    saved: '已保存。下一条消息起用 {model}。', cleared: '已改回 {client} 的默认模型。',
    invalid: '请填客户端认得的模型名，比如 {example}。', failed: '没能保存模型，请重试。',
    hint: '填 {client} 支持的任意模型名，从下一条消息开始生效。',
    listed: '这里是 {client} 在这台电脑上给你的账号提供的模型，从下一条消息开始生效。',
    unlisted: '把这台电脑上的 Link 升级到最新版，这里就能从你账号可用的模型里选。',
    defaultOption: '客户端默认', defaultMarked: '{label}（默认）', gone: '{model}（已不可用）',
  },
} satisfies Dict<string>;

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
  // Only what the client itself says this account can run: a guessed name fails the task.
  const offered = device.capabilities.models?.[agent] ?? [];
  const suggestions = offered.map((model) => model.id);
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
  if (offered.length) {
    return (
      <div className="client-switch" data-model-choice={employeeId}>
        <label className="field"><span>{t('label')}</span>
          <select value={stored} disabled={busy} onChange={(event) => void save(event.target.value)}>
            <option value="">{t('defaultOption')}</option>
            {offered.map((model) => <option key={model.id} value={model.id}>
              {model.isDefault ? t('defaultMarked').replace('{label}', model.label ?? model.id) : model.label ?? model.id}{model.label && model.label !== model.id ? ` · ${model.id}` : ''}
            </option>)}
            {stored && !offered.some((model) => model.id === stored) ? <option value={stored}>{t('gone').replace('{model}', stored)}</option> : null}
          </select>
        </label>
        <p className="helper">{t('listed').replace('{client}', client)}</p>
        {note ? <p className={note.error ? 'warn' : 'helper'} role={note.error ? 'alert' : 'status'}>{note.text}</p> : null}
      </div>
    );
  }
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
      <p className="helper">{t(agent === 'codex' ? 'unlisted' : 'hint').replace('{client}', client)}</p>
      {note ? <p className={note.error ? 'warn' : 'helper'} role={note.error ? 'alert' : 'status'}>{note.text}</p> : null}
    </div>
  );
}
