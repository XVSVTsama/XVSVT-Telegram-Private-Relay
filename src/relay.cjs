'use strict';
const { randomBytes, createHash } = require('node:crypto');
const { createRelay, HOUR } = require('./core.cjs');
const { openNodeStore } = require('./storage-node.cjs');

/**
 * Self-hosted Node entry point. Routing lives in core.cjs; this wrapper keeps
 * the synchronous invite/status commands used by service.cjs.
 */
function openRelay(file, call, now = Date.now, botUsername = 'telegrambot', options = {}) {
  const store = openNodeStore(file);
  const relay = createRelay({ store, call, now, botUsername, ...options });
  return {
    handle: relay.handle,
    cleanup: relay.cleanup,
    invite() {
      const code = randomBytes(24).toString('base64url');
      const digest = createHash('sha256').update(code).digest('hex');
      if (!store.createInviteSync(digest, now() + HOUR)) throw new Error('ALREADY_BOUND');
      return code;
    },
    status() {
      const { owner, offset, expires, active_guest } = store.getStateSync();
      return { bound: !!owner, offset, inviteExpires: expires || null, activeGuest: active_guest || null };
    },
    close: () => store.close(),
  };
}

module.exports = { openRelay };
