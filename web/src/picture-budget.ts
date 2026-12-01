// Only pictures near the viewport hold browser decoders. Release offscreen
// pictures instead of relying on loading="lazy", which retains decoded images.
export function pictureBudget(limit: number) {
  const wanted = new Map<object, { changed: (active: boolean) => void; cost: number }>();
  const active = new Map<object, number>();
  const admit = () => {
    let used = [...active.values()].reduce((sum, cost) => sum + cost, 0);
    for (const [key, { changed, cost }] of wanted) {
      if (!active.has(key) && used + cost <= limit) { active.set(key, cost); used += cost; changed(true); }
    }
  };
  return {
    take(key: object, changed: (active: boolean) => void, cost = 1) {
      const used = [...active.values()].reduce((sum, n) => sum + n, 0);
      if (!Number.isSafeInteger(cost) || cost < 1 || used + cost > limit) return false;
      wanted.set(key, { changed, cost }); active.set(key, cost); changed(true); return true;
    },
    show(key: object, changed: (active: boolean) => void, cost = 1) { if (!Number.isSafeInteger(cost) || cost < 1 || cost > limit) return; wanted.set(key, { changed, cost }); admit(); },
    hide(key: object) {
      const changed = wanted.get(key);
      wanted.delete(key);
      if (active.delete(key)) changed?.changed(false);
      admit();
    },
  };
}
