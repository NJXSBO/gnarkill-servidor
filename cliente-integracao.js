/**
 * Trecho de integração para o cliente do jogo (referência, não é o jogo).
 * Substitui as rotas públicas de sinalização por UM WebSocket próprio.
 * O código manual continua existindo como fallback se isto falhar.
 *
 * Uso:
 *   const sig = new Sinalizacao('wss://SEU-SERVIDOR/ws', {
 *     onSignal: (kind, payload) => { /* offer/answer/ice -> RTCPeerConnection */ },
 *     onPeer: (evento, room) => { /* peer-joined, peer-disconnected, ... */ },
 *     onReady: (room, bothReady) => {},
 *   });
 *   const { code } = await sig.criarSala('gnarkill');   // host
 *   await sig.entrarSala(code, 'yuki');                 // guest
 *   sig.sinal('offer', pc.localDescription);
 */
class Sinalizacao {
  constructor(url, handlers = {}) {
    this.url = url;
    this.handlers = handlers;
    this.ws = null;
    this.code = null;
    this.role = null;
    this.token = localStorage.getItem('duelo-sig-token') || null;
    this.pending = new Map(); // type -> resolve
    this.closedByUs = false;
  }

  conectar() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url);
      this.ws.onopen = () => resolve();
      this.ws.onerror = (e) => reject(e);
      this.ws.onmessage = (ev) => this._onMessage(JSON.parse(ev.data));
      this.ws.onclose = () => {
        if (!this.closedByUs && this.code && this.token) {
          // Reconecta e retoma o lugar na sala com o token.
          setTimeout(async () => {
            try {
              await this.conectar();
              this._send({ type: 'resume', code: this.code, token: this.token });
            } catch { /* o fallback manual assume daqui */ }
          }, 1500);
        }
      };
    });
  }

  _send(obj) { this.ws.send(JSON.stringify(obj)); }
  _wait(type) { return new Promise(res => this.pending.set(type, res)); }

  _onMessage(msg) {
    const waiter = this.pending.get(msg.type);
    if (waiter) { this.pending.delete(msg.type); waiter(msg); }
    switch (msg.type) {
      case 'created': case 'joined': case 'resumed':
        this.code = msg.code; this.role = msg.role; this.token = msg.token;
        localStorage.setItem('duelo-sig-token', msg.token);
        break;
      case 'signal':
        this.handlers.onSignal?.(msg.kind, msg.payload, msg.from);
        break;
      case 'ready-state':
        this.handlers.onReady?.(msg.room, msg.bothReady);
        break;
      case 'peer-joined': case 'peer-left':
      case 'peer-disconnected': case 'peer-reconnected': case 'presence':
        this.handlers.onPeer?.(msg.type, msg.room);
        break;
      case 'error':
        this.handlers.onError?.(msg.code, msg.message);
        break;
    }
  }

  async criarSala(character) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) await this.conectar();
    const p = this._wait('created');
    this._send({ type: 'create', character });
    return p;
  }

  async entrarSala(code, character) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) await this.conectar();
    const p = this._wait('joined');
    this._send({ type: 'join', code: code.trim().toUpperCase(), character });
    return p;
  }

  sinal(kind, payload) { this._send({ type: 'signal', kind, payload }); }
  pronto(ready, character) { this._send({ type: 'ready', ready, character }); }
  presenca(character) { this._send({ type: 'presence', character }); }
  sair() { this.closedByUs = true; this._send({ type: 'leave' }); this.ws.close(); }
}
