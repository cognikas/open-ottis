'use client';

import { useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { askEngineAction } from '../app/actions/engine.ts';
import type { EngineAnswer } from '../lib/server/engine.ts';
import { localInputToIso, refusalText } from '../lib/ui/format.ts';
import { useTimeZone } from './TimeZone.tsx';
import { Badge, Card, Mono, VerdictBadge, buttonClass, inputClass } from './ui.tsx';

export interface Option {
  id: string;
  label: string;
}

type Action = 'wake' | 'deliver' | 'relay' | 'send' | 'change-config' | 'wa-admin';
const ACTIONS: { id: Action; label: string }[] = [
  { id: 'wake', label: 'wake: does a message wake Ottis' },
  { id: 'deliver', label: 'deliver: after the gate (pause, caps, triage)' },
  { id: 'relay', label: 'relay: from a chat to a session' },
  { id: 'send', label: 'send: to a chat through Ottis' },
  { id: 'change-config', label: 'change-config' },
  { id: 'wa-admin', label: 'wa-admin' },
];
const CONFIG_KINDS = ['chat', 'person', 'session', 'route', 'rule', 'grant', 'relay', 'settings'];

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <label className="block text-sm">
      <span className="mb-1 block font-medium">{label}</span>
      {children}
    </label>
  );
}

function Check({ name, label, value, onChange }: { name: string; label: string; value: boolean; onChange: (name: string, v: boolean) => void }) {
  return (
    <label className="flex items-center gap-2 text-sm">
      <input type="checkbox" checked={value} onChange={(e) => onChange(name, e.target.checked)} className="h-4 w-4 rounded border-slate-300" />
      {label}
    </label>
  );
}

const FLAGS: Record<Action, { name: string; label: string }[]> = {
  wake: [
    { name: 'mentionsOttis', label: 'mentions Ottis' },
    { name: 'quotesOttis', label: 'quotes an Ottis message' },
    { name: 'followUp', label: 'follow-up in an open conversation' },
    { name: 'fromMe', label: 'sent from Ottis’s own number' },
    { name: 'forwarded', label: 'forwarded' },
  ],
  deliver: [{ name: 'paused', label: 'Ottis is paused' }],
  relay: [
    { name: 'online', label: 'session online' },
    { name: 'hasSecrets', label: 'content has secrets' },
    { name: 'urgent', label: 'urgent' },
    { name: 'forwarded', label: 'forwarded' },
  ],
  send: [
    { name: 'ottisRunning', label: 'Ottis is running' },
    { name: 'hasSecrets', label: 'content has secrets' },
    { name: 'urgent', label: 'urgent' },
    { name: 'carlosActiveInSession', label: 'Carlos active in session' },
    { name: 'replyToAddressed', label: 'replies to a message addressed to Ottis' },
    { name: 'forwarded', label: 'forwarded' },
  ],
  'change-config': [{ name: 'forwarded', label: 'forwarded' }],
  'wa-admin': [{ name: 'forwarded', label: 'forwarded' }],
};

export function EngineForm({ actors, chats, sessions }: { actors: Option[]; chats: Option[]; sessions: Option[] }) {
  const tz = useTimeZone();
  const [action, setAction] = useState<Action>('wake');
  const [actor, setActor] = useState(actors.find((a) => a.id === 'special:unknown')?.id ?? actors[0]?.id ?? '');
  const [chat, setChat] = useState(chats[0]?.id ?? '');
  const [session, setSession] = useState(sessions[0]?.id ?? '');
  const [configKind, setConfigKind] = useState('chat');
  const [messageKind, setMessageKind] = useState<'text' | 'captioned-image' | 'media'>('text');
  const [contentKind, setContentKind] = useState<'text' | 'file' | 'media'>('text');
  const [rateLimited, setRateLimited] = useState<'none' | 'per-chat' | 'per-sender' | 'global'>('none');
  const [triageVerdict, setTriageVerdict] = useState<'none' | 'wake' | 'skip'>('none');
  const [text, setText] = useState('');
  const [at, setAt] = useState('');
  const [flags, setFlags] = useState<Record<string, boolean>>({ ottisRunning: true, online: true });
  const [answer, setAnswer] = useState<EngineAnswer | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const usesChat = action !== 'change-config';
  const setFlag = (name: string, v: boolean) => setFlags((f) => ({ ...f, [name]: v }));

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setProblem(null);
    setAnswer(null);
    const input: Record<string, unknown> = { action, actor };
    if (usesChat && chat) input.chat = chat;
    if (action === 'relay' && session) input.session = session;
    if (action === 'change-config') input.configKind = configKind;
    if (action === 'wake') {
      input.messageKind = messageKind;
      if (messageKind !== 'media' && text) input.text = text;
    }
    if (action === 'deliver') {
      input.rateLimited = rateLimited;
      input.triageVerdict = triageVerdict;
    }
    if (action === 'relay' || action === 'send') input.contentKind = contentKind;
    for (const f of FLAGS[action]) input[f.name] = flags[f.name] === true;
    if (at) {
      const iso = localInputToIso(at, tz); // typed in local time, sent as ISO UTC
      if (!iso) {
        setBusy(false);
        return setProblem('That time is not valid.');
      }
      input.at = iso;
    }
    try {
      const r = await askEngineAction(input);
      if (!r.ok) return setProblem(refusalText(r.error));
      if (r.problem) return setProblem(r.problem);
      setAnswer(r.answer);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid gap-6 lg:grid-cols-5">
      <form onSubmit={submit} className="space-y-4 lg:col-span-2">
        <Card>
          <div className="space-y-4">
            <Field label="Action">
              <select className={inputClass} value={action} onChange={(e) => setAction(e.target.value as Action)}>
                {ACTIONS.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Actor">
              <select className={inputClass} value={actor} onChange={(e) => setActor(e.target.value)}>
                {actors.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.label}
                  </option>
                ))}
              </select>
            </Field>
            {usesChat ? (
              <Field label={action === 'wa-admin' ? 'Chat (optional)' : 'Chat'}>
                <select className={inputClass} value={chat} onChange={(e) => setChat(e.target.value)}>
                  {action === 'wa-admin' ? <option value="">none (settings)</option> : null}
                  {chats.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </select>
              </Field>
            ) : (
              <Field label="Configuration kind">
                <select className={inputClass} value={configKind} onChange={(e) => setConfigKind(e.target.value)}>
                  {CONFIG_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {k}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            {action === 'relay' ? (
              <Field label="Session">
                <select className={inputClass} value={session} onChange={(e) => setSession(e.target.value)}>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label}
                    </option>
                  ))}
                </select>
              </Field>
            ) : null}
            {action === 'wake' ? (
              <>
                <Field label="Message kind">
                  <select className={inputClass} value={messageKind} onChange={(e) => setMessageKind(e.target.value as typeof messageKind)}>
                    <option value="text">text</option>
                    <option value="captioned-image">captioned image</option>
                    <option value="media">media</option>
                  </select>
                </Field>
                {messageKind !== 'media' ? (
                  <Field label={`Text (${text.length}/500)`}>
                    <textarea className={inputClass} rows={3} maxLength={500} value={text} onChange={(e) => setText(e.target.value.slice(0, 500))} />
                  </Field>
                ) : null}
              </>
            ) : null}
            {action === 'deliver' ? (
              <>
                <Field label="Rate limit full">
                  <select className={inputClass} value={rateLimited} onChange={(e) => setRateLimited(e.target.value as typeof rateLimited)}>
                    <option value="none">none</option>
                    <option value="per-chat">per chat</option>
                    <option value="per-sender">per sender</option>
                    <option value="global">global</option>
                  </select>
                </Field>
                <Field label="Triage verdict">
                  <select className={inputClass} value={triageVerdict} onChange={(e) => setTriageVerdict(e.target.value as typeof triageVerdict)}>
                    <option value="none">none</option>
                    <option value="wake">wake</option>
                    <option value="skip">skip</option>
                  </select>
                </Field>
              </>
            ) : null}
            {action === 'relay' || action === 'send' ? (
              <Field label="Content kind">
                <select className={inputClass} value={contentKind} onChange={(e) => setContentKind(e.target.value as typeof contentKind)}>
                  <option value="text">text</option>
                  <option value="file">file</option>
                  <option value="media">media</option>
                </select>
              </Field>
            ) : null}
            <div className="space-y-2">
              {FLAGS[action].map((f) => (
                <Check key={f.name} name={f.name} label={f.label} value={flags[f.name] === true} onChange={setFlag} />
              ))}
            </div>
            <Field label="At (local time, optional; default now)">
              <input type="datetime-local" className={inputClass} value={at} onChange={(e) => setAt(e.target.value)} />
            </Field>
            <button type="submit" className={buttonClass} disabled={busy || !actor}>
              Ask
            </button>
          </div>
        </Card>
      </form>
      <div className="lg:col-span-3">
        {problem ? <p className="rounded-lg border border-rose-200 bg-rose-50 p-4 text-sm text-rose-800 dark:border-rose-500/30 dark:bg-rose-500/10 dark:text-rose-300">{problem}</p> : null}
        {answer ? <AnswerView answer={answer} /> : null}
        {!answer && !problem ? <p className="text-sm text-slate-500">The verdict will appear here.</p> : null}
      </div>
    </div>
  );
}

function AnswerView({ answer }: { answer: EngineAnswer }) {
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <span className="text-2xl">
            <VerdictBadge verdict={answer.verdict} />
          </span>
          <Mono>{answer.ruleId}</Mono>
        </div>
        <p className="mt-3 text-sm">{answer.reason}</p>
        {answer.obligations.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1">
            {answer.obligations.map((o, i) => (
              <Badge key={`o${i}`} tone="amber">
                {o}
              </Badge>
            ))}
          </div>
        ) : null}
      </Card>
      <Card title="Trace (rules tried, in order)">
        <ol className="space-y-2 text-sm">
          {answer.trace.map((t) => (
            <li key={t.ruleId} className="flex flex-wrap items-baseline gap-2">
              <span className="font-mono text-xs tabular-nums text-slate-500">{t.priority}</span>
              <Mono>{t.ruleId}</Mono>
              <VerdictBadge verdict={t.effect} />
              {t.matched ? <Badge tone="green">matched</Badge> : <span className="text-xs text-slate-500 dark:text-slate-400">no: {t.why}</span>}
            </li>
          ))}
        </ol>
      </Card>
      <Card title="Request the engine saw">
        <pre className="overflow-x-auto whitespace-pre-wrap break-words font-mono text-xs text-slate-700 dark:text-slate-300">{JSON.stringify(answer.request, null, 2)}</pre>
      </Card>
    </div>
  );
}
