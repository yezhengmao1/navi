import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

type Events = ExtensionAPI["events"];
const pending = new WeakMap<Events, number>();

/** Keep the pane blocked until the last overlapping prompt closes. Labels are public. */
export async function withHerdrBlocked<T>(events: Events | undefined, label: string, open: () => Promise<T>): Promise<T> {
  if (!events) return open();
  pending.set(events, (pending.get(events) ?? 0) + 1);
  try {
    events.emit("herdr:blocked", { active: true, label });
    return await open();
  } finally {
    const remaining = pending.get(events)! - 1;
    if (remaining) pending.set(events, remaining);
    else {
      pending.delete(events);
      events.emit("herdr:blocked", { active: false });
    }
  }
}
