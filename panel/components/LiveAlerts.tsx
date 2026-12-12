'use client';

// The alerts list, kept current over /ws/alerts with the session cookie.
import { useEffect, useRef, useState } from 'react';
import type { Alert } from '../lib/server/alerts.ts';
import { fmtTime } from '../lib/ui/format.ts';
import { useTimeZone } from './TimeZone.tsx';
import { Badge, Empty, Mono, Table, Td } from './ui.tsx';

const MAX = 500;
const PING_MS = 60_000;

function isAlert(v: unknown): v is Alert {
  if (v === null || typeof v !== 'object') return false;
  const a = v as Record<string, unknown>;
  return typeof a.id === 'string' && typeof a.type === 'string' && typeof a.severity === 'string' && typeof a.at === 'string' && a.ids !== null && typeof a.ids === 'object';
}

export function LiveAlerts({ initial }: { initial: Alert[] }) {
  const tz = useTimeZone();
  const [alerts, setAlerts] = useState<Alert[]>(initial);
  const [state, setState] = useState<'connecting' | 'live' | 'offline'>('connecting');
  const retry = useRef(0);

  useEffect(() => {
    let ws: WebSocket | null = null;
    let ping: ReturnType<typeof setInterval> | undefined;
    let again: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const connect = () => {
      setState('connecting');
      ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws/alerts`);
      ws.onmessage = (e: MessageEvent) => {
        if (typeof e.data !== 'string' || e.data.length > 4096) return;
        let msg: unknown;
        try {
          msg = JSON.parse(e.data);
        } catch {
          return;
        }
        if (msg === null || typeof msg !== 'object') return;
        const m = msg as { type?: unknown; alert?: unknown };
        if (m.type === 'ready') {
          retry.current = 0;
          setState('live');
          ping = setInterval(() => ws?.readyState === WebSocket.OPEN && ws.send('{"type":"ping"}'), PING_MS);
        } else if (m.type === 'alert' && isAlert(m.alert)) {
          const a = m.alert;
          setAlerts((list) => (list.some((x) => x.id === a.id) ? list : [a, ...list].slice(0, MAX)));
        }
      };
      ws.onclose = (e: CloseEvent) => {
        clearInterval(ping);
        setState('offline');
        if (stopped) return;
        // Not allowed: stop; anything else: back off and retry.
        if (e.code === 4401 || e.code === 4403) return;
        retry.current = Math.min(retry.current + 1, 6);
        again = setTimeout(connect, 1000 * 2 ** retry.current);
      };
    };
    connect();
    return () => {
      stopped = true;
      clearInterval(ping);
      clearTimeout(again);
      ws?.close(1000);
    };
  }, []);

  return (
    <>
      <p className="mb-4 flex items-center gap-2 text-sm text-slate-600 dark:text-slate-400">
        Live updates:{' '}
        {state === 'live' ? <Badge tone="green">connected</Badge> : state === 'connecting' ? <Badge tone="amber">connecting</Badge> : <Badge tone="red">offline</Badge>}
      </p>
      {alerts.length === 0 ? (
        <Empty>No alerts in the last 180 days.</Empty>
      ) : (
        <Table head={['When', 'Severity', 'Alert', 'Ids']}>
          {alerts.map((a) => (
            <tr key={a.id}>
              <Td className="whitespace-nowrap text-xs">{fmtTime(a.at, tz)}</Td>
              <Td>
                <Badge tone={a.severity === 'critical' ? 'red' : a.severity === 'warning' ? 'amber' : 'blue'}>{a.severity}</Badge>
              </Td>
              <Td>
                <Mono>{a.type}</Mono>
              </Td>
              <Td className="text-xs">
                {Object.entries(a.ids).map(([k, v]) => (
                  <span key={k} className="mr-3 inline-block">
                    <span className="text-slate-500">{k}</span> <Mono>{String(v)}</Mono>
                  </span>
                ))}
              </Td>
            </tr>
          ))}
        </Table>
      )}
    </>
  );
}
