import { useEffect, useState } from 'react';

// Re-renders every half minute, for "in 3h" and "heard from 12s ago".
export function useClock(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(t);
  }, []);
  return now;
}
