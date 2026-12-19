// Loaded only when VITE_DEMO=1 (see main.tsx): the page talks to fixtures instead of a hub.
import { mockResponse } from "./mock.ts";

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init) => mockResponse(input, init) ?? realFetch(input, init);

// The live-events stream: opens at once and never emits, so the header reads "Live" and nothing refetches.
class DemoEventSource extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSED = 2;
  readyState = DemoEventSource.CONNECTING;
  constructor(readonly url: string) {
    super();
    setTimeout(() => {
      this.readyState = DemoEventSource.OPEN;
      this.dispatchEvent(new Event("open"));
    }, 0);
  }
  close(): void {
    this.readyState = DemoEventSource.CLOSED;
  }
}
Object.defineProperty(window, "EventSource", { value: DemoEventSource, configurable: true, writable: true });
