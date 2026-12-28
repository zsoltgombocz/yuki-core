/**
 * The part of a WebSocket the providers use: Node's built-in client (Node 22+)
 * fits it, and tests hand in a fake.
 */
export interface VoiceSocket {
  readonly readyState: number;
  binaryType: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', fn: () => void): void;
  addEventListener(type: 'message', fn: (e: { data: unknown }) => void): void;
  addEventListener(type: 'close', fn: (e: { code: number; reason: string }) => void): void;
  addEventListener(type: 'error', fn: (e: unknown) => void): void;
}

/** Opens a socket with request headers (the API key goes in a header, never in the URL). */
export type VoiceSocketFactory = (url: string, headers: Record<string, string>) => VoiceSocket;

/** `readyState` of an open socket. */
export const SOCKET_OPEN = 1;

type NodeWebSocketCtor = new (
  url: string,
  init: { headers: Record<string, string> },
) => VoiceSocket;

/**
 * Node's built-in WebSocket client (undici), which takes request headers as a
 * second argument (not part of the browser API, hence the cast).
 */
export const nodeSocketFactory: VoiceSocketFactory = (url, headers) => {
  const Ctor = (globalThis as unknown as { WebSocket?: NodeWebSocketCtor }).WebSocket;
  if (Ctor === undefined) throw new Error('this Node.js has no built-in WebSocket (Node 22+)');
  const ws = new Ctor(url, { headers });
  ws.binaryType = 'arraybuffer';
  return ws;
};

/** Bytes of a binary socket message (ArrayBuffer, a typed array or a Node Buffer), else undefined. */
export function bytesOf(data: unknown): Uint8Array | undefined {
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data))
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  return undefined;
}
