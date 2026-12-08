import { installGuestRuntime } from "./runtime";
import type { GuestGlobal } from "./runtime";

installGuestRuntime(globalThis as unknown as GuestGlobal, { lockdown: true });
