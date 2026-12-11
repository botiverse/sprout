/**
 * Trusted-native `<HostSecretInput>` slot component and policy rule descriptor.
 */
import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { HostComponentRules } from "@sprout-build/protocol";
import { SAFE_SECRET_NAME_RE } from "../constants.js";
import { useSproutView } from "../context.js";
import { useSproutSecretVault } from "./secretVault.js";

export interface HostSecretInputProps {
  readonly name?: string;
  readonly label?: string;
  readonly placeholder?: string;
  readonly helperText?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
}

/**
 * Trusted-native secret input slot (`<HostSecretInput>`).
 *
 * Security invariants:
 * - Policy enforces `$forbidEvents: true`, `$forbidAuthorStyle: true`, `$forbidFormAncestor: true`.
 * - Plaintext value lives strictly in React state/DOM inside this host component and is NEVER
 *   passed to QuickJS `dispatch`, VNode props, or ancestor `<form>` elements.
 * - Marked `data-sprout-secret=""` so `extractVNodeEventArgument` redacts any bubbled events.
 * - Renders an unforgeable host security badge indicating the agent cannot read the secret.
 */
export function HostSecretInput({
  name = "secret",
  label,
  placeholder,
  helperText,
  required = false,
  disabled = false,
}: HostSecretInputProps): ReactNode {
  const view = useSproutView();
  const vault = useSproutSecretVault();
  const inputId = useId();
  const locale = view?.locale ?? "en";
  const isReadOnly = view?.readOnly === true || disabled;
  const safeName = typeof name === "string" && SAFE_SECRET_NAME_RE.test(name) ? name : "secret";
  const [value, setValue] = useState("");
  const [revealed, setRevealed] = useState(false);
  const valueRef = useRef("");
  valueRef.current = value;

  const clear = useCallback(() => {
    valueRef.current = "";
    setValue("");
    setRevealed(false);
  }, []);

  useEffect(() => {
    if (!vault) return;
    return vault.registerField(safeName, () => valueRef.current, clear);
  }, [vault, safeName, clear]);

  const badgeText =
    locale === "zh"
      ? "端到端加密 · Agent 无法读取"
      : "End-to-end encrypted · agent cannot read";

  return (
    <div
      data-sprout-secret=""
      data-sprout-secret-name={safeName}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 6,
        padding: "10px 12px",
        borderRadius: 8,
        border: "1px solid var(--sprout-border, rgba(128,128,128,0.3))",
        backgroundColor: "var(--sprout-bg-raised, rgba(128,128,128,0.05))",
      }}
      onInput={(e) => e.stopPropagation()}
      onChange={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      onKeyUp={(e) => e.stopPropagation()}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        {label ? (
          <label
            htmlFor={inputId}
            style={{
              fontSize: 13,
              fontWeight: 600,
              color: "var(--sprout-fg, inherit)",
            }}
          >
            {label}
            {required ? " *" : ""}
          </label>
        ) : (
          <span />
        )}
        <span
          data-sprout-secret-badge=""
          style={{
            fontSize: 11,
            fontWeight: 600,
            color: "var(--sprout-fg-muted, #475569)",
          }}
        >
          {badgeText}
        </span>
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <input
          id={inputId}
          type={revealed ? "text" : "password"}
          autoComplete="off"
          spellCheck={false}
          aria-required={required || undefined}
          disabled={isReadOnly}
          placeholder={placeholder}
          value={value}
          onChange={(e) => {
            e.stopPropagation();
            if (isReadOnly) return;
            valueRef.current = e.currentTarget.value;
            setValue(e.currentTarget.value);
          }}
          style={{
            flex: 1,
            minWidth: 0,
            padding: "6px 10px",
            borderRadius: 6,
            fontSize: 13,
            border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
            backgroundColor: "var(--sprout-bg, #ffffff)",
            color: "var(--sprout-fg, inherit)",
          }}
        />
        {!isReadOnly ? (
          <button
            type="button"
            data-sprout-secret-toggle=""
            aria-pressed={revealed}
            onClick={(e) => {
              e.stopPropagation();
              setRevealed((r) => !r);
            }}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              fontSize: 12,
              fontWeight: 500,
              cursor: "pointer",
              border: "1px solid var(--sprout-border, rgba(128,128,128,0.35))",
              backgroundColor: "var(--sprout-bg, #ffffff)",
              color: "var(--sprout-fg, inherit)",
            }}
          >
            {revealed ? (locale === "zh" ? "隐藏" : "Hide") : locale === "zh" ? "显示" : "Show"}
          </button>
        ) : null}
      </div>
      {helperText ? (
        <div style={{ fontSize: 12, color: "var(--sprout-fg-muted, #475569)" }}>{helperText}</div>
      ) : null}
    </div>
  );
}

export const HOST_SECRET_INPUT_RULES: HostComponentRules = {
  $forbidEvents: true,
  $forbidAuthorStyle: true,
  $forbidFormAncestor: true,
};
