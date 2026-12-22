import { EventEmitter } from "node:events";
export class Bus {
  events = new EventEmitter();
  on(name: string, fn: (value: unknown) => void) {
    this.events.on(name, fn);
    return () => {
      this.events.off(name, fn);
    };
  }
  emit(name: string, data: unknown) {
    this.events.emit(name, data);
  }
}
