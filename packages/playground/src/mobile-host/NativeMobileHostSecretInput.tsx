/**
 * Trusted-Native `<HostSecretInput>` override for Mobile WebView hosts.
 *
 * Security invariants:
 * - Zero `<input>` element inside the WebView DOM — plaintext NEVER enters WebView or QuickJS.
 * - Tapping delegates over `__sproutBridge` to the native Android `FLAG_SECURE` / iOS secure sheet.
 * - Only `{ submitted, keyHint }` returns to the WebView to update the visual sealed indicator.
 */
import { createContext, useContext, useState } from "react";
import type { ReactNode } from "react";
import type { HostSecretInputProps } from "@sprout-build/react/registry";
import type { SecretResultCommand } from "./bridge";

export interface NativeSecretContextValue {
  readonly version: number;
  readonly requestSecret: (
    fieldName: string,
    label?: string,
    placeholder?: string,
  ) => Promise<SecretResultCommand>;
  readonly getSealedReceipt: (fieldName: string) => SecretResultCommand | undefined;
}

export const NativeSecretContext = createContext<NativeSecretContextValue | null>(null);

export function NativeMobileHostSecretInput({
  name = "secret",
  label,
  placeholder,
  helperText,
  required = false,
  disabled = false,
}: HostSecretInputProps): ReactNode {
  const ctx = useContext(NativeSecretContext);
  const safeName = typeof name === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(name) ? name : "secret";
  const [busy, setBusy] = useState(false);

  const activeReceipt = ctx?.getSealedReceipt(safeName);
  const submitted = Boolean(activeReceipt?.submitted);

  const handleOpenSheet = async () => {
    if (!ctx || disabled || busy) return;
    setBusy(true);
    try {
      await ctx.requestSecret(safeName, label, placeholder);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="sprout-mobile-secret-box"
      data-sprout-secret=""
      data-sprout-secret-name={safeName}
      data-sprout-native-secret="true"
    >
      <div className="sprout-mobile-secret-header">
        <span className="sprout-mobile-secret-label">
          {label ?? safeName}
          {required ? " *" : ""}
        </span>
        <span className="sprout-mobile-secret-badge" data-sprout-secret-badge="">
          Native FLAG_SECURE · Agent cannot read
        </span>
      </div>
      <button
        type="button"
        className="sprout-mobile-secret-trigger"
        disabled={disabled || busy}
        onClick={() => {
          void handleOpenSheet();
        }}
      >
        <span>
          {busy
            ? "Opening secure input"
            : submitted
              ? `Sealed natively (${activeReceipt?.keyHint ?? "••••"}) — tap to replace`
              : placeholder ?? "Enter secret in native secure sheet"}
        </span>
        <span aria-hidden="true">{submitted ? "✓" : "🔒"}</span>
      </button>
      {helperText ? <span className="sprout-mobile-secret-helper">{helperText}</span> : null}
    </div>
  );
}
