import { useEffect, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { Banner, Button, ConfigProvider, Input, Spinner } from "@pika-lab/react";
import { usePikaAppearance } from "./usePikaAppearance";
import { SproutIcon } from "./chat/icons";
import "./chat/chat.css";

export function PlaygroundAuthLoading(): ReactNode {
  const { pikaTheme, themeMode } = usePikaAppearance();
  const [showSpinner, setShowSpinner] = useState(false);

  useEffect(() => {
    const id = setTimeout(() => setShowSpinner(true), 250);
    return () => clearTimeout(id);
  }, []);

  return (
    <ConfigProvider theme={pikaTheme} themeMode={themeMode}>
      <div
        className="playground-auth-screen"
        data-testid="auth-loading"
        aria-busy="true"
      >
        {showSpinner ? <Spinner aria-label="Checking session" /> : null}
      </div>
    </ConfigProvider>
  );
}

export function PlaygroundAuthGate({
  initialError,
  onSubmitToken,
}: {
  readonly initialError?: string | null;
  readonly onSubmitToken: (rawInput: string) => Promise<string | null>;
}): ReactNode {
  const { pikaTheme, themeMode } = usePikaAppearance();
  const [value, setValue] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(initialError ?? null);
  const inputWrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    if (!window.matchMedia?.("(hover: hover) and (pointer: fine)").matches) return;
    inputWrapRef.current?.querySelector("input")?.focus();
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = value.trim();
    if (!trimmed || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      const err = await onSubmitToken(trimmed);
      if (err) setError(err);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <ConfigProvider theme={pikaTheme} themeMode={themeMode}>
      <div className="playground-auth-screen" data-testid="auth-gate">
        <form className="playground-auth-card" onSubmit={(e) => void handleSubmit(e)}>
          <div className="playground-auth-emblem" aria-hidden>
            <SproutIcon size={24} />
          </div>
          <h1 className="playground-auth-title">Sign in to Sprout Playground</h1>
          <p className="playground-auth-desc">
            Paste your access token or invite link once — your browser stays signed in across tabs.
          </p>
          <div className="playground-auth-fields" ref={inputWrapRef}>
            <Input
              type="password"
              size="large"
              placeholder="Access token or invite URL"
              aria-label="Access token"
              data-testid="auth-token-input"
              value={value}
              disabled={submitting}
              onUpdateValue={(next) => {
                setValue(next);
                if (error) setError(null);
              }}
            />
            <Button
              attrType="submit"
              type="primary"
              size="large"
              block
              loading={submitting}
              disabled={!value.trim() || submitting}
              data-testid="auth-submit-btn"
            >
              Sign in
            </Button>
          </div>
          {error ? (
            <Banner
              type="error"
              bordered
              className="playground-auth-error"
              role="alert"
              data-testid="auth-error"
            >
              {error}
            </Banner>
          ) : null}
        </form>
      </div>
    </ConfigProvider>
  );
}
