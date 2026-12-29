import { useEffect } from 'react';
import { getSocket } from '@/api/socket';

export function useRealtime(event: string, handler: (payload: any) => void) {
  useEffect(() => {
    const s = getSocket();
    s.on(event, handler);
    return () => {
      s.off(event, handler);
    };
  }, [event, handler]);
}
