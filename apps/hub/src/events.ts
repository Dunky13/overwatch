import { EventEmitter } from "node:events";
import type { z } from "zod";
import type { ChangeEvent } from "@overwatch/protocol";

export type Change = z.infer<typeof ChangeEvent>;

// In-process change feed behind GET /api/events.
export class EventBus {
  private readonly emitter = new EventEmitter();
  constructor() {
    this.emitter.setMaxListeners(100);
  }
  emit(type: Change["type"], id: string, now: Date = new Date()): void {
    const change: Change = { type, id, at: now.toISOString() };
    this.emitter.emit("change", change);
  }
  subscribe(fn: (c: Change) => void): () => void {
    this.emitter.on("change", fn);
    return () => this.emitter.off("change", fn);
  }
}
