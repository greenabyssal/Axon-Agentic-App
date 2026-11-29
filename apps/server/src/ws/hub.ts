import type { WsEvent } from '@agentapp/shared';

export interface WsClientSocket {
  readyState: number;
  send(data: string): void;
  on(event: 'close' | 'error', listener: () => void): unknown;
}

export class WsHub {
  private readonly clients = new Set<WsClientSocket>();

  register(socket: WsClientSocket): void {
    this.clients.add(socket);
    socket.on('close', () => {
      this.clients.delete(socket);
    });
    socket.on('error', () => {
      this.clients.delete(socket);
    });
  }

  broadcast(event: WsEvent): void {
    const payload = JSON.stringify(event);
    for (const client of this.clients) {
      if (client.readyState === 1) {
        client.send(payload);
      }
    }
  }

  clientCount(): number {
    return this.clients.size;
  }
}
