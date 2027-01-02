/**
 * Rooms: one person speaks, every listener reads (and optionally hears) it in their own language on their own phone.
 * This module serves both routes: #/rooms (lobby, then the host's live room) and #/join/<code> (the listener).
 */
import { clear, Scope } from '../../core/dom.js';

export default {
  /**
   * @param {HTMLElement} root
   * @param {import('../shell.js').ViewContext} ctx
   */
  async mount(root, ctx) {
    root.classList.add('rooms');
    let part = new Scope();
    ctx.scope.add(() => part.dispose());
    /** Each screen gets its own teardown scope, so moving from the lobby into a room leaves nothing behind. */
    const stage = () => {
      part.dispose();
      part = new Scope();
      clear(root);
      ctx.setActions([]);
      return { ...ctx, scope: part };
    };

    if (ctx.route.name === 'join') {
      const { mountGuest } = await import('./rooms/guest.js');
      await mountGuest(root, stage());
      return;
    }

    const host = await import('./rooms/host.js');
    const showLobby = async () => {
      const { mountLobby } = await import('./rooms/lobby.js');
      await mountLobby(root, stage(), { onStarted: showHost });
    };
    const showHost = () => host.mountHost(root, stage(), { onEnded: showLobby });
    if (host.hasLiveRoom()) showHost();
    else await showLobby();
  },
};
