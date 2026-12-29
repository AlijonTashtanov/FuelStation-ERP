import { io, Socket } from 'socket.io-client';

let socket: Socket | null = null;

export function getSocket(): Socket {
  if (!socket) {
    socket = io({
      path: '/api/realtime',
      transports: ['websocket'],
      withCredentials: true,
      autoConnect: true,
      reconnection: true,
    });
  }
  return socket;
}
