const WS_URL = import.meta.env.VITE_WS_URL || undefined;

const PLAYER_ID_KEY = 'cfq-player-id';
const PLAYER_NAME_KEY = 'cfq-player-name';
const LOBBY_CODE_KEY = 'cfq-lobby-code';

function read(key) {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function write(key, value) {
  try {
    if (value == null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* private mode — fall back to an in-memory id for this tab */
  }
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `p-${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}

let cachedSecretId = null;

/**
 * A durable, SECRET identity so refreshing or losing connection reclaims your
 * seat and score. It is only ever sent in the socket handshake — never compare
 * it against lobby payloads, which carry the public id instead.
 */
function getSecretPlayerId() {
  if (cachedSecretId) return cachedSecretId;
  cachedSecretId = read(PLAYER_ID_KEY) || randomId();
  write(PLAYER_ID_KEY, cachedSecretId);
  return cachedSecretId;
}

export function loadPlayerName() {
  return read(PLAYER_NAME_KEY) || '';
}

export function savePlayerName(name) {
  write(PLAYER_NAME_KEY, name);
}

export function rememberLobbyCode(code) {
  write(LOBBY_CODE_KEY, code || null);
}

export function loadLobbyCode() {
  return read(LOBBY_CODE_KEY) || '';
}

// The public id the server assigned us; this is what "me" looks like in lobby payloads.
let publicPlayerId = null;
const publicIdListeners = new Set();

export function getPublicPlayerId() {
  return publicPlayerId;
}

export function onPublicPlayerId(listener) {
  publicIdListeners.add(listener);
  return () => publicIdListeners.delete(listener);
}

// socket.io-client is only downloaded once someone opens multiplayer, so solo
// players never pay for it.
let socketPromise = null;
let socket = null;

function loadSocket() {
  if (!socketPromise) {
    socketPromise = import('socket.io-client').then(({ io }) => {
      socket = io(WS_URL, {
        autoConnect: false,
        transports: ['websocket', 'polling'],
        auth: { playerId: getSecretPlayerId() },
        reconnection: true,
        reconnectionDelay: 400,
        reconnectionDelayMax: 4000,
      });
      socket.on('session', ({ playerId } = {}) => {
        publicPlayerId = playerId || null;
        for (const listener of publicIdListeners) listener(publicPlayerId);
      });
      return socket;
    });
  }
  return socketPromise;
}

/** Loads (if needed) and connects the shared socket. */
export async function connectSocket() {
  const s = await loadSocket();
  if (!s.connected) s.connect();
  return s;
}

export function isSocketConnected() {
  return Boolean(socket?.connected);
}

/** Emit on the shared socket; a no-op until multiplayer has been opened. */
export function emit(...args) {
  if (socket) socket.emit(...args);
}
