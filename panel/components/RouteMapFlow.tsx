'use client';

import '@xyflow/react/dist/style.css';
import { Background, Controls, MarkerType, Position, ReactFlow } from '@xyflow/react';
import type { Edge, Node } from '@xyflow/react';
import { useMemo } from 'react';
import type { RouteMap } from '../lib/server/policy.ts';

const ROW = 90;
const SESSION_X = 640;

function clip(s: string | null, max = 40): string | null {
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export default function RouteMapFlow({ map }: { map: RouteMap }) {
  const { nodes, edges } = useMemo(() => {
    const nodes: Node[] = [
      ...map.chats.map((c, i) => ({
        id: c.id,
        position: { x: 0, y: i * ROW },
        data: { label: `${c.name} (${c.mode})` },
        sourcePosition: Position.Right,
        targetPosition: Position.Right,
        type: 'input',
        draggable: true,
        connectable: false,
      })),
      ...map.sessions.map((s, i) => ({
        id: s.id,
        position: { x: SESSION_X, y: i * ROW },
        data: { label: `${s.name} · ${s.kind}` },
        sourcePosition: Position.Left,
        targetPosition: Position.Left,
        type: 'output',
        draggable: true,
        connectable: false,
      })),
    ];
    const edges: Edge[] = map.routes.map((r) => {
      const live = r.status === 'active' && (r.grant === 'active' || r.grant === 'permanent');
      const color = live ? '#059669' : r.status === 'active' ? '#d97706' : '#94a3b8';
      const filters = [r.in ? `in: ${clip(r.in)}` : null, r.out ? `out: ${clip(r.out)}` : null].filter(Boolean).join(' · ');
      return {
        id: r.id,
        source: r.chatId,
        target: r.sessionId,
        label: `${r.direction}${filters ? ` — ${filters}` : ''}${live ? '' : ` (${r.status}, grant ${r.grant ?? 'none'})`}`,
        animated: live,
        style: { stroke: color, strokeWidth: 2, strokeDasharray: r.status === 'active' ? undefined : '6 4' },
        markerEnd: r.direction === 'out' ? undefined : { type: MarkerType.ArrowClosed, color },
        markerStart: r.direction === 'in' ? undefined : { type: MarkerType.ArrowClosed, color },
        labelStyle: { fontSize: 11 },
      };
    });
    return { nodes, edges };
  }, [map]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      fitView
      nodesConnectable={false}
      elementsSelectable={false}
      edgesFocusable={false}
      proOptions={{ hideAttribution: true }}
      minZoom={0.2}
    >
      <Background />
      <Controls showInteractive={false} />
    </ReactFlow>
  );
}
