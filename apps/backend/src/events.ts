import { EventEmitter } from "node:events";

export type EventName =
  | "download.progress"
  | "download.state_changed"
  | "camera.connectivity_changed"
  | "auth.state_changed"
  | "sync.progress"
  | "sync.state_changed"
  | "delete_day.progress"
  | "delete_day.state_changed"
  | "classification.progress"
  | "classification.state_changed"
  | "person.confirmed"
  | "recording.updated"
  | "live.progress"
  | "live.state_changed"
  | "camera.control_changed"
  | "talkback.state_changed";

class Bus extends EventEmitter {
  publish(event: EventName, payload: unknown): void {
    const wrapped = { event, payload, ts: new Date().toISOString() };
    this.emit("event", wrapped);

    if (event === "sync.progress" || event === "sync.state_changed") {
      const msg = (payload as Record<string, unknown>)?.message ?? "";
      const poll = (payload as Record<string, unknown>)?.poll ?? "";
      const status = (payload as Record<string, unknown>)?.status ?? "";
      console.log(`[sync] ${event} poll=${poll} status=${status} ${msg}`);
    }
  }
}

export const bus = new Bus();
