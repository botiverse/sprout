import { act } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import type { ActorIdentity, ComponentRegistryPolicy } from "@sprout-build/protocol";
import { useSproutNodeState, useSproutView, useTextInputGuard } from "../src/static";
import type { SproutComponentRegistry } from "../src/view";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

export const AUTHOR: ActorIdentity = {
  actorId: "u_author",
  isAuthor: true,
  isChannelMember: true,
  isAgent: false,
};

export const TEST_RULES: ComponentRegistryPolicy = {
  Card: {},
  Stack: {},
  Text: {},
  Button: {},
  Input: {},
  Link: {},
  Popover: {},
};

const TestButton = ({
  disabled,
  onClick,
  "data-testid": testId,
  children,
}: {
  disabled?: boolean;
  onClick?: (e: unknown) => void;
  "data-testid"?: string;
  children?: ReactNode;
}) => {
  const view = useSproutView();
  const node = useSproutNodeState();
  const isDisabled = Boolean(disabled || view?.readOnly || node.stagePending);
  return (
    <button
      type="button"
      data-testid={testId}
      data-pending={node.pending ? "true" : "false"}
      data-stage-pending={node.stagePending ? "true" : "false"}
      disabled={isDisabled}
      onClick={isDisabled ? undefined : () => onClick?.({ $event: { type: "click" } })}
    >
      {children}
      {node.pending ? " (Saving…)" : ""}
    </button>
  );
};

const TestInput = ({
  value,
  onValueChange,
  "data-testid": testId,
}: {
  value?: string;
  onValueChange?: (v: string) => boolean | void;
  "data-testid"?: string;
}) => {
  const view = useSproutView();
  const node = useSproutNodeState();
  const readOnly = view?.readOnly === true;
  const effectiveValue =
    node.conflict && node.conflictDraft !== undefined ? node.conflictDraft : value;
  const guard = useTextInputGuard<HTMLInputElement>(effectiveValue, (ev) => {
    if (readOnly) return false;
    const next = ev.currentTarget.value;
    if (node.conflict && node.nodeId) view?.onConflictDraftChange?.(node.nodeId, next);
    return onValueChange?.(next);
  });
  return (
    <input
      data-testid={testId}
      data-sprout-unsent={guard.unsent ? "" : undefined}
      data-sprout-pending={node.pending ? "" : undefined}
      data-sprout-conflict-field={node.conflict ? "" : undefined}
      aria-describedby={node.conflictDescribedBy || undefined}
      value={guard.value ?? ""}
      disabled={readOnly}
      onChange={readOnly ? undefined : guard.onChange}
      onCompositionStart={readOnly ? undefined : guard.onCompositionStart}
      onCompositionEnd={readOnly ? undefined : guard.onCompositionEnd}
    />
  );
};

export const TEST_COMPONENTS: SproutComponentRegistry = {
  rules: TEST_RULES,
  componentNames: Object.keys(TEST_RULES),
  components: {
    Card: ({
      title,
      "data-testid": tid,
      children,
    }: {
      title?: string;
      "data-testid"?: string;
      children?: ReactNode;
    }) => (
      <div data-testid={tid}>
        {title ? <h3>{title}</h3> : null}
        {children}
      </div>
    ),
    Stack: ({ "data-testid": tid, children }: { "data-testid"?: string; children?: ReactNode }) => (
      <div data-testid={tid}>{children}</div>
    ),
    Text: ({ "data-testid": tid, children }: { "data-testid"?: string; children?: ReactNode }) => (
      <span data-testid={tid}>{children}</span>
    ),
    Button: TestButton,
    Input: TestInput,
    Link: ({
      href,
      "data-testid": tid,
      children,
    }: {
      href?: string;
      "data-testid"?: string;
      children?: ReactNode;
    }) => (
      <a href={href} data-testid={tid}>
        {children}
      </a>
    ),
    Popover: ({
      title,
      trigger,
      content,
      "data-testid": tid,
    }: {
      title?: string;
      trigger?: ReactNode;
      content?: ReactNode;
      "data-testid"?: string;
    }) => (
      <div data-testid={tid}>
        <div data-slot="trigger">{trigger}</div>
        <div data-slot="content">
          {title}
          {content}
        </div>
      </div>
    ),
  },
};

export async function flushMicrotasks(rounds = 6): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

export function setNativeInputValue(
  el: HTMLInputElement | HTMLTextAreaElement,
  value: string,
): void {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")!.set!;
  setter.call(el, value);
}

export function createDomMount(): { root: ReturnType<typeof createRoot>; el: HTMLDivElement } {
  const el = document.createElement("div");
  document.body.appendChild(el);
  return { root: createRoot(el), el };
}
