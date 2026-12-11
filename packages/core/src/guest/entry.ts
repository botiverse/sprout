import { installGuestRuntime } from "./runtime.js";
import type { GuestGlobal } from "./runtime.js";

installGuestRuntime(globalThis as unknown as GuestGlobal, { lockdown: true });
