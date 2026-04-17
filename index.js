const MODULE_NAME = 'stmpRelay';
const MAX_RECONNECT_ATTEMPTS = 10;
const RECONNECT_INTERVAL_MS = 5000;
const PAIRING_TIMEOUT_MS = 8000;
const DEFAULT_SETTINGS = Object.freeze({
  relayUrl: '',
});

const EXTENSION_FOLDER = (() => {
  const marker = '/scripts/extensions/';
  const sourceUrl = import.meta.url;
  const markerIndex = sourceUrl.indexOf(marker);

  if (markerIndex === -1) {
    return 'third-party/st-multiplayer-relay';
  }

  return sourceUrl
    .slice(markerIndex + marker.length)
    .replace(/\/[^/]+$/, '');
})();

let internalApiPromise = null;
let panelBound = false;
let historyEventsBound = false;

function getContextSafe() {
  const context = globalThis.SillyTavern?.getContext?.();

  if (!context) {
    throw new Error('SillyTavern context is not available');
  }

  return context;
}

function getSettings() {
  const context = getContextSafe();
  if (!context.extensionSettings[MODULE_NAME]) {
    context.extensionSettings[MODULE_NAME] = { ...DEFAULT_SETTINGS };
  }

  for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
    if (!(key in context.extensionSettings[MODULE_NAME])) {
      context.extensionSettings[MODULE_NAME][key] = value;
    }
  }

  return context.extensionSettings[MODULE_NAME];
}

async function loadInternalApi() {
  if (!internalApiPromise) {
    internalApiPromise = import('/script.js').catch(() => ({}));
  }

  return internalApiPromise;
}

async function persistSettings() {
  const context = getContextSafe();
  const internalApi = await loadInternalApi();
  const saveCandidates = [
    [context, context.saveSettingsDebounced],
    [context, context.saveSettings],
    [internalApi, internalApi.saveSettingsDebounced],
    [internalApi, internalApi.saveSettings],
    [globalThis, globalThis.saveSettingsDebounced],
    [globalThis, globalThis.saveSettings],
  ];

  for (const [owner, candidate] of saveCandidates) {
    if (typeof candidate !== 'function') {
      continue;
    }

    await Promise.resolve(candidate.call(owner));
    return true;
  }

  console.warn('ST Multiplayer Relay: no compatible settings save API found');
  return false;
}

function queueSettingsSave() {
  persistSettings().catch((error) => {
    console.warn('ST Multiplayer Relay: failed to save settings', error);
  });
}

function showToast(level, text) {
  if (!globalThis.toastr || !text) {
    return;
  }

  const method = typeof globalThis.toastr[level] === 'function' ? level : 'info';
  globalThis.toastr[method](text, 'ST Multiplayer Relay');
}

function validateRelayUrl(relayUrl) {
  let parsedUrl;

  try {
    parsedUrl = new URL(String(relayUrl || '').trim());
  } catch (_error) {
    throw new Error('Relay WS URL must be a valid absolute ws:// or wss:// URL');
  }

  if (!['ws:', 'wss:'].includes(parsedUrl.protocol)) {
    throw new Error('Relay WS URL must start with ws:// or wss://');
  }

  if (parsedUrl.searchParams.get('role') !== 'host') {
    throw new Error('Relay WS URL must include role=host');
  }

  if (!parsedUrl.searchParams.get('roomId')) {
    throw new Error('Relay WS URL must include roomId');
  }

  if (!parsedUrl.searchParams.get('hostPairKey')) {
    throw new Error('Relay WS URL must include hostPairKey');
  }

  return parsedUrl.toString();
}

function removeListener(eventSource, eventName, handler) {
  if (!eventSource || !eventName || !handler) {
    return;
  }

  if (typeof eventSource.off === 'function') {
    eventSource.off(eventName, handler);
    return;
  }

  if (typeof eventSource.removeListener === 'function') {
    eventSource.removeListener(eventName, handler);
  }
}

function normalizeTimestamp(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }

  if (value instanceof Date) {
    return value.getTime();
  }

  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? Date.now() : parsed.getTime();
}

function mapChatToRelayEntries() {
  const context = getContextSafe();
  const chat = Array.isArray(context.chat) ? context.chat : [];

  return chat
    .filter((message) => message && typeof message === 'object')
    .map((message) => {
      const text = String(message.mes || '').trim();
      if (!text) {
        return null;
      }

      if (message.is_system) {
        return {
          type: 'system',
          author: message.name || 'System',
          text,
          createdAt: normalizeTimestamp(message.send_date || message.gen_finished || message.gen_started),
        };
      }

      return {
        type: message.is_user ? 'player_turn' : 'ai_reply',
        author: message.name || (message.is_user ? context.name1 || 'User' : context.name2 || 'Tavern'),
        text,
        createdAt: normalizeTimestamp(message.send_date || message.gen_finished || message.gen_started),
      };
    })
    .filter(Boolean);
}

const TavernBridge = {
  getLatestAssistantReply() {
    const context = getContextSafe();
    const chat = Array.isArray(context.chat) ? context.chat : [];

    for (let index = chat.length - 1; index >= 0; index -= 1) {
      const message = chat[index];
      if (!message || message.is_user || message.is_system) {
        continue;
      }

      const text = String(message.mes || '').trim();
      if (text) {
        return text;
      }
    }

    return '';
  },

  async sendUserMessage(text, turnId) {
    const context = getContextSafe();

    if (!Array.isArray(context.chat)) {
      throw new Error('Open a SillyTavern chat before using relay');
    }

    if (typeof context.sendMessageAsUser === 'function') {
      await context.sendMessageAsUser(text);
      return;
    }

    const internalApi = await loadInternalApi();
    if (typeof internalApi.sendMessageAsUser === 'function') {
      await internalApi.sendMessageAsUser(text);
      return;
    }

    const message = {
      name: context.name1 || 'User',
      is_user: true,
      is_system: false,
      mes: text,
      send_date: Date.now(),
      extra: {
        relayTurnId: turnId,
      },
    };

    context.chat.push(message);
    context.addOneMessage(message);

    if (context.eventSource?.emit && context.eventTypes?.MESSAGE_SENT) {
      await context.eventSource.emit(context.eventTypes.MESSAGE_SENT, context.chat.length - 1);
    }

    if (typeof context.saveChat === 'function') {
      await context.saveChat();
    }
  },

  async generateReply(turnId) {
    const context = getContextSafe();

    if (!Array.isArray(context.chat)) {
      throw new Error('Open a SillyTavern chat before using relay');
    }

    const baselineLength = context.chat.length;
    const replyPromise = this.waitForReply(turnId, {
      baselineLength,
      baselineReply: this.getLatestAssistantReply(),
      mode: 'submit',
    });
    const internalApi = await loadInternalApi();

    if (typeof context.generate === 'function') {
      await context.generate('normal');
    } else if (typeof internalApi.Generate === 'function') {
      await internalApi.Generate('normal');
    } else {
      throw new Error('No compatible SillyTavern generation API found');
    }

    return replyPromise;
  },

  async regenerateReply(turnId) {
    const context = getContextSafe();

    if (!Array.isArray(context.chat)) {
      throw new Error('Open a SillyTavern chat before using relay');
    }

    const baselineLength = context.chat.length;
    const baselineReply = this.getLatestAssistantReply();
    if (!baselineReply) {
      throw new Error('No AI reply available to regenerate');
    }

    const replyPromise = this.waitForReply(turnId, {
      baselineLength,
      baselineReply,
      mode: 'regenerate',
    });
    const internalApi = await loadInternalApi();

    if (typeof context.generate === 'function') {
      await context.generate('regenerate');
    } else if (typeof internalApi.Generate === 'function') {
      await internalApi.Generate('regenerate');
    } else {
      throw new Error('No compatible SillyTavern regeneration API found');
    }

    return replyPromise;
  },

  waitForReply(turnId, options) {
    const context = getContextSafe();
    const eventSource = context.eventSource;
    const eventTypes = context.eventTypes || context.event_types || {};
    const baselineLength = Number(options?.baselineLength) || 0;
    const baselineReply = String(options?.baselineReply || '');
    const mode = options?.mode === 'regenerate' ? 'regenerate' : 'submit';

    return new Promise((resolve, reject) => {
      let settled = false;
      let pollId = 0;
      let timeoutId = 0;

      const cleanup = () => {
        window.clearInterval(pollId);
        window.clearTimeout(timeoutId);
        removeListener(eventSource, eventTypes.MESSAGE_RECEIVED, inspectChat);
        removeListener(eventSource, eventTypes.GENERATION_ENDED, handleGenerationEnded);
        removeListener(eventSource, eventTypes.GENERATION_STOPPED, handleGenerationStopped);
      };

      const finish = (callback, value) => {
        if (settled) {
          return;
        }

        settled = true;
        cleanup();
        callback(value);
      };

      const getLatestReply = () => {
        const currentReply = TavernBridge.getLatestAssistantReply();
        if (!currentReply) {
          return { reply: '', changed: false };
        }

        const currentLength = Array.isArray(context.chat) ? context.chat.length : 0;
        const changed = currentLength > baselineLength || currentReply !== baselineReply;
        return { reply: currentReply, changed };
      };

      const inspectChat = () => {
        const { reply, changed } = getLatestReply();
        if (!reply) {
          return;
        }

        if (mode === 'regenerate') {
          if (changed) {
            finish(resolve, reply);
          }
          return;
        }

        if (changed) {
          finish(resolve, reply);
        }
      };

      const handleGenerationStopped = () => {
        const { reply } = getLatestReply();
        if (reply) {
          finish(resolve, reply);
          return;
        }

        finish(reject, new Error(`Generation ended without a reply for turn ${turnId}`));
      };

      const handleGenerationEnded = () => {
        const { reply, changed } = getLatestReply();
        if (!reply) {
          return;
        }

        if (mode === 'regenerate' || changed) {
          finish(resolve, reply);
        }
      };

      if (typeof eventSource?.on === 'function') {
        eventSource.on(eventTypes.MESSAGE_RECEIVED, inspectChat);
        eventSource.on(eventTypes.GENERATION_ENDED, handleGenerationEnded);
        eventSource.on(eventTypes.GENERATION_STOPPED, handleGenerationStopped);
      }

      pollId = window.setInterval(inspectChat, 500);
      timeoutId = window.setTimeout(() => {
        finish(reject, new Error(`Timed out waiting for Tavern reply (${turnId})`));
      }, 120000);

      inspectChat();
    });
  },

  async submitTurn(text, turnId) {
    await this.sendUserMessage(text, turnId);
    return this.generateReply(turnId);
  },

  async regenerateTurn(turnId) {
    return this.regenerateReply(turnId);
  },
};

const RelayController = {
  socket: null,
  reconnectTimer: null,
  reconnectWanted: false,
  isGenerating: false,
  historySyncTimer: null,
  pairingTimer: null,
  lastHistorySignature: '',
  reconnectAttemptCount: 0,
  isPaired: false,
  fatalDisconnectReason: '',

  async init() {
    await this.renderSettings();
    this.bindSettings();
    this.bindHistoryEvents();
    this.refreshUi();
  },

  async renderSettings() {
    if (document.getElementById('stmp-relay-url')) {
      return;
    }

    const context = getContextSafe();
    const html = await context.renderExtensionTemplateAsync(EXTENSION_FOLDER, 'settings', {
      title: 'ST Multiplayer Relay',
      relayUrl: getSettings().relayUrl,
    });

    $('#extensions_settings2').append(html);
  },

  bindSettings() {
    if (panelBound) {
      return;
    }

    panelBound = true;

    $('#stmp-relay-url').on('input', () => {
      getSettings().relayUrl = String($('#stmp-relay-url').val() || '').trim();
      queueSettingsSave();
    });

    $('#stmp-relay-connect').on('click', () => {
      this.connect(true).catch((error) => {
        this.setStatus('Error', error.message);
      });
    });

    $('#stmp-relay-disconnect').on('click', () => {
      this.disconnect(true);
    });

    $('#stmp-relay-reset').on('click', () => {
      this.reset();
    });
  },

  setStatus(status, lastEvent = status) {
    $('#stmp-relay-status').text(status);
    $('#stmp-relay-last-event').text(lastEvent);
    this.refreshUi();
  },

  refreshUi() {
    const connected = this.socket?.readyState === WebSocket.OPEN;
    const canDisconnect = Boolean(this.socket || this.reconnectWanted || this.reconnectTimer);
    $('#stmp-relay-connect').prop('disabled', connected);
    $('#stmp-relay-disconnect').prop('disabled', !canDisconnect);
    $('#stmp-relay-reset').prop('disabled', false);
  },

  buildHistorySignature(entries) {
    return JSON.stringify(entries.map((entry) => [
      entry.type,
      entry.author,
      entry.text,
      entry.createdAt,
    ]));
  },

  syncChatHistory(force = false) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return;
    }

    const entries = mapChatToRelayEntries();
    const signature = this.buildHistorySignature(entries);

    if (!force && signature === this.lastHistorySignature) {
      return;
    }

    this.lastHistorySignature = signature;
    this.send('sync_chat_history', { entries });
    this.setStatus('Connected', `Chat synced (${entries.length})`);
  },

  scheduleHistorySync(force = false) {
    window.clearTimeout(this.historySyncTimer);
    this.historySyncTimer = window.setTimeout(() => {
      this.syncChatHistory(force);
    }, force ? 0 : 250);
  },

  bindHistoryEvents() {
    if (historyEventsBound) {
      return;
    }

    historyEventsBound = true;

    const context = getContextSafe();
    const eventSource = context.eventSource;
    const eventTypes = context.eventTypes || context.event_types || {};
    const sync = () => this.scheduleHistorySync(false);

    [
      eventTypes.CHAT_CHANGED,
      eventTypes.CHAT_LOADED,
      eventTypes.MESSAGE_SENT,
      eventTypes.MESSAGE_RECEIVED,
      eventTypes.MESSAGE_EDITED,
      eventTypes.MESSAGE_DELETED,
      eventTypes.GENERATION_ENDED,
    ].filter(Boolean).forEach((eventName) => {
      if (typeof eventSource?.on === 'function') {
        eventSource.on(eventName, sync);
      }
    });
  },

  disconnect(manual = true) {
    if (manual) {
      this.reconnectWanted = false;
      this.reconnectAttemptCount = 0;
      this.isPaired = false;
      this.fatalDisconnectReason = '';
    }

    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    window.clearTimeout(this.historySyncTimer);
    window.clearTimeout(this.pairingTimer);
    this.pairingTimer = null;

    const previousSocket = this.socket;
    this.socket = null;

    if (previousSocket && previousSocket.readyState < WebSocket.CLOSING) {
      previousSocket.close();
    }

    if (manual) {
      this.lastHistorySignature = '';
      this.setStatus('Disconnected', 'Manual disconnect');
    } else {
      this.refreshUi();
    }
  },

  stopReconnect(reason, closeSocket = false) {
    this.reconnectWanted = false;
    this.reconnectTimer = null;
    this.reconnectAttemptCount = 0;
    this.isPaired = false;
    this.fatalDisconnectReason = String(reason || '').trim();
    window.clearTimeout(this.reconnectTimer);
    window.clearTimeout(this.pairingTimer);
    this.pairingTimer = null;

    if (closeSocket && this.socket && this.socket.readyState < WebSocket.CLOSING) {
      this.socket.close();
    }

    this.setStatus('Stopped', this.fatalDisconnectReason || 'Reconnect stopped');
  },

  scheduleReconnect() {
    if (!this.reconnectWanted) {
      return;
    }

    if (this.reconnectAttemptCount >= MAX_RECONNECT_ATTEMPTS) {
      this.reconnectWanted = false;
      this.reconnectTimer = null;
      this.setStatus('Stopped', `Reconnect limit reached (${MAX_RECONNECT_ATTEMPTS})`);
      showToast('warning', `Relay reconnect limit reached (${MAX_RECONNECT_ATTEMPTS})`);
      return;
    }

    this.reconnectAttemptCount += 1;
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      this.connect(false).catch((error) => {
        this.stopReconnect(error.message || 'Reconnect failed');
        showToast('error', error.message || 'Reconnect failed');
      });
    }, RECONNECT_INTERVAL_MS);
    this.setStatus('Reconnecting', `Retry ${this.reconnectAttemptCount}/${MAX_RECONNECT_ATTEMPTS} in ${Math.round(RECONNECT_INTERVAL_MS / 1000)}s`);
  },

  async connect(userInitiated) {
    const relayUrl = String($('#stmp-relay-url').val() || '').trim();

    if (!relayUrl) {
      throw new Error('Relay WS URL is required');
    }

    const normalizedRelayUrl = validateRelayUrl(relayUrl);

    getSettings().relayUrl = normalizedRelayUrl;
    queueSettingsSave();
    $('#stmp-relay-url').val(normalizedRelayUrl);
    this.reconnectWanted = true;
    this.fatalDisconnectReason = '';
    this.isPaired = false;
    window.clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    window.clearTimeout(this.pairingTimer);
    this.pairingTimer = null;
    if (userInitiated) {
      this.reconnectAttemptCount = 0;
    }

    const previousSocket = this.socket;
    this.socket = null;

    if (previousSocket && previousSocket.readyState < WebSocket.CLOSING) {
      previousSocket.close();
    }

    this.setStatus('Connecting', userInitiated ? 'Opening relay socket' : 'Retrying relay socket');

    const socket = new WebSocket(normalizedRelayUrl);
    this.socket = socket;
    this.lastHistorySignature = '';

    socket.addEventListener('open', () => {
      if (this.socket !== socket) {
        return;
      }

      this.setStatus('Connecting', 'Relay socket connected, waiting for pairing');
      this.pairingTimer = window.setTimeout(() => {
        if (this.socket !== socket || this.isPaired) {
          return;
        }

        this.stopReconnect('Pairing timeout. Check roomId and hostPairKey in Relay WS URL.', true);
        showToast('warning', 'Relay pairing timed out. Check roomId and hostPairKey.');
      }, PAIRING_TIMEOUT_MS);
    });

    socket.addEventListener('message', (event) => {
      if (this.socket !== socket) {
        return;
      }

      this.handleMessage(event).catch((error) => {
        console.error(error);
        this.setStatus('Error', error.message || String(error));
      });
    });

    socket.addEventListener('error', () => {
      if (this.socket === socket) {
        this.setStatus('Error', 'Relay socket error');
      }
    });

    socket.addEventListener('close', (event) => {
      if (this.socket !== socket) {
        return;
      }

      this.socket = null;
      window.clearTimeout(this.pairingTimer);
      this.pairingTimer = null;

      if (this.fatalDisconnectReason) {
        this.setStatus('Stopped', this.fatalDisconnectReason);
        return;
      }

      if (!this.isPaired && event.code === 1008) {
        this.stopReconnect(event.reason || 'Relay pairing rejected', false);
        return;
      }

      this.isPaired = false;

      if (this.reconnectWanted) {
        this.scheduleReconnect();
      } else {
        this.setStatus('Disconnected', 'Relay socket closed');
      }
    });
  },

  reset() {
    this.disconnect(true);
    getSettings().relayUrl = '';
    this.lastHistorySignature = '';
    $('#stmp-relay-url').val('');
    queueSettingsSave();
    this.setStatus('Idle', 'Settings reset');
  },

  send(type, payload = {}) {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Relay socket is not connected');
    }

    this.socket.send(JSON.stringify({ type, payload }));
  },

  async handleMessage(event) {
    const message = JSON.parse(event.data);

    switch (message.type) {
      case 'host_paired':
        this.isPaired = true;
        this.fatalDisconnectReason = '';
        this.reconnectAttemptCount = 0;
        window.clearTimeout(this.pairingTimer);
        this.pairingTimer = null;
        this.setStatus('Paired', `Host paired for room ${message.payload.roomId}`);
        showToast('success', 'Relay socket paired');
        this.scheduleHistorySync(true);
        break;
      case 'submit_turn':
        await this.handleSubmitTurn(message.payload);
        break;
      case 'regenerate_last':
        await this.handleRegenerateTurn(message.payload);
        break;
      case 'error':
        if (!this.isPaired) {
          this.stopReconnect(message.payload.message || 'Relay pairing failed', true);
          showToast('error', message.payload.message || 'Relay pairing failed');
          break;
        }

        this.setStatus('Error', message.payload.message || 'Unknown relay error');
        showToast('error', message.payload.message || 'Unknown relay error');
        break;
      default:
        this.setStatus('Connected', `Unhandled relay event: ${message.type}`);
        break;
    }
  },

  async handleSubmitTurn(payload) {
    const turnId = String(payload.turnId || '');
    const message = String(payload.message || '');

    if (!turnId || !message) {
      throw new Error('submit_turn payload is incomplete');
    }

    if (this.isGenerating) {
      this.send('generation_failed', {
        turnId,
        error: 'Tavern is already generating',
      });
      return;
    }

    this.isGenerating = true;
    this.setStatus('Generating', `Submitting turn ${turnId.slice(0, 8)}`);

    try {
      this.send('generation_started', { turnId });
      const reply = await TavernBridge.submitTurn(message, turnId);
      this.send('generation_finished', { turnId, reply });
      this.scheduleHistorySync(true);
      this.setStatus('Connected', `Generation finished for ${turnId.slice(0, 8)}`);
    } catch (error) {
      this.send('generation_failed', {
        turnId,
        error: error.message || String(error),
      });
      this.setStatus('Error', error.message || String(error));
      showToast('error', error.message || String(error));
    } finally {
      this.isGenerating = false;
      this.refreshUi();
    }
  },

  async handleRegenerateTurn(payload) {
    const turnId = String(payload.turnId || '');

    if (!turnId) {
      throw new Error('regenerate_last payload is incomplete');
    }

    if (this.isGenerating) {
      this.send('generation_failed', {
        turnId,
        error: 'Tavern is already generating',
      });
      return;
    }

    this.isGenerating = true;
    this.setStatus('Generating', `Regenerating ${turnId.slice(0, 8)}`);

    try {
      this.send('generation_started', { turnId });
      const reply = await TavernBridge.regenerateTurn(turnId);
      this.send('generation_finished', { turnId, reply });
      this.scheduleHistorySync(true);
      this.setStatus('Connected', `Regeneration finished for ${turnId.slice(0, 8)}`);
    } catch (error) {
      this.send('generation_failed', {
        turnId,
        error: error.message || String(error),
      });
      this.setStatus('Error', error.message || String(error));
      showToast('error', error.message || String(error));
    } finally {
      this.isGenerating = false;
      this.refreshUi();
    }
  },
};

export async function onActivate() {
  const context = getContextSafe();
  const boot = () => RelayController.init().catch((error) => {
    console.error('ST Multiplayer Relay init failed', error);
    showToast('error', error.message || String(error));
  });

  if (document.getElementById('extensions_settings2')) {
    boot();
    return;
  }

  if (typeof context.eventSource?.once === 'function' && context.eventTypes?.APP_READY) {
    context.eventSource.once(context.eventTypes.APP_READY, boot);
    return;
  }

  window.setTimeout(boot, 1000);
}
