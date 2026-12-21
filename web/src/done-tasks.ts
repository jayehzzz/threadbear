// The done card's Tasks strip, as the Mac draws it (composer_card.rs
// render_done_tasks; docs/protocol/task-workspace.md, "On the phone and the
// website"): the user's tasks an agent finished here, theirs to close with a
// tick (which closes one at once; an untick opens it again). Only a row that carries `doneTasks`
// has one: its runner has Tasks on. Every `next` row is a follow-up; an
// older runner's `offers` are ignored (retired 18 Dec 2026).

export type DoneTasks = {
  closes: { taskId: string; number: number; title: string; on: boolean }[];
};

// A tick on its way: which row (closeKey) and what it asked for.
export type TaskTick = { key: string; on: boolean };

export const closeKey = (taskId: string) => `close:${taskId}`;

export type CloseRow = { taskId: string; key: string; on: boolean; words: string; state: string; tip: string };

export function doneTaskRows(strip: DoneTasks | undefined, pending?: TaskTick): CloseRow[] {
  return (strip?.closes ?? []).map((c): CloseRow => {
    const key = closeKey(c.taskId);
    const on = pending?.key === key ? pending.on : c.on;
    return {
      taskId: c.taskId,
      key,
      on,
      words: `Close #${c.number} ${c.title}`,
      state: on ? 'Closed' : "Agent says it's finished",
      tip: on ? 'Closed. Untick to open it again' : 'The agent says this is finished. Tick to close the task now',
    };
  });
}
