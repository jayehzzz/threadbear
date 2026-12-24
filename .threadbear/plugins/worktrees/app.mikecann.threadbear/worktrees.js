// Several threads work on this repo at once, each in its own worktree: which
// ones have work that isn't on main yet, and which are dirty. Spares (set
// aside for the next thread) are nobody's, so they're left out.
export async function read({ git }) {
  const trees = (await git("worktrees")).filter((t) => !(t.locked ?? "").startsWith("threadbear spare"));
  const busy = trees.filter((t) => t.changes || t.ahead);
  return {
    summary: busy.length ? `${busy.length} with work not on main` : "All on main",
    items: trees.map((t) => {
      const bits = [t.branch ?? "detached", t.ahead ? `${t.ahead} ahead of main` : "nothing ahead of main"];
      if (t.changes) bits.push(`${t.changes} uncommitted`);
      return {
        title: t.name,
        detail: bits.join(" · "),
        icon: "folder",
        tone: t.changes ? "attention" : t.ahead ? undefined : "done",
        trailing: t.here ? "this thread" : undefined,
      };
    }),
  };
}
