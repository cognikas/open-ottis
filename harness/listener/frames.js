// One OpenWA socket.io frame to the message payload waRawFromMessage takes (docs/phase-3.md frame shape):
// {type: 'event', payload: {event: 'message.received', data: <message>}}. Null for anything else.
import { CHAT_ID } from '../../tools/openwa/types.ts';
import { waRawFromMessage } from '../../tools/events/raw.ts';

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// the only message fields the event's raw reads (tools/events/raw.ts); nothing else is carried on
const FIELDS = ['id', 'chatId', 'from', 'to', 'author', 'fromMe', 'type', 'body', 'timestamp', 'quotedMessage', 'mentionedJidList', 'mentionedIds', 'isForwarded'];

/** The incoming chat message in a frame as {msg, raw}, msg reduced to the fields above; null if the frame is anything else or malformed. */
export function messageFromFrame(frame) {
  if (!isObject(frame) || frame.type !== 'event' || !isObject(frame.payload)) return null;
  if (frame.payload.event !== 'message.received' || !isObject(frame.payload.data)) return null;
  const data = frame.payload.data;
  const msg = {};
  for (const k of FIELDS) if (Object.hasOwn(data, k)) msg[k] = data[k];
  const raw = waRawFromMessage(msg);
  if (!raw || !CHAT_ID.test(raw.chat) || !CHAT_ID.test(raw.sender) || raw.sender.endsWith('@g.us')) return null;
  return { msg, raw };
}
