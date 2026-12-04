import { useCallback, type KeyboardEvent } from "react";
import { draftKeyIdentity, type DraftKey } from "@/lib/draft-store";
import { useArgumentCompletions, type ArgumentCompletion } from "@/hooks/useArgumentCompletions";

export interface ChatInputArgumentCompletionProps {
  onGetArgumentCompletions?: (name: string, prefix: string, signal: AbortSignal) => Promise<ArgumentCompletion[] | null>;
  argumentCompletionScope?: string;
  getArgumentCompletionScope?: () => string;
  extensionUiOpen?: boolean;
}

type HookOptions = Pick<Parameters<typeof useArgumentCompletions>[0], "value" | "composing" | "textarea" | "commands" | "onApply">;
type Completion = ReturnType<typeof useArgumentCompletions>;

export function useChatInputArgumentCompletions({
  draftKey, sessionId, remotePeer, argumentCompletionScope, getArgumentCompletionScope,
  extensionUiOpen, readOnly, onGetArgumentCompletions, ...options
}: HookOptions & ChatInputArgumentCompletionProps & {
  draftKey?: DraftKey;
  sessionId?: string | null;
  remotePeer?: string;
  readOnly: boolean;
}) {
  const isOwnerCurrent = useCallback(() => !getArgumentCompletionScope || getArgumentCompletionScope() === argumentCompletionScope,
    [argumentCompletionScope, getArgumentCompletionScope]);
  return useArgumentCompletions({
    ...options,
    owner: JSON.stringify([draftKey ? draftKeyIdentity(draftKey) : null, sessionId ?? null, remotePeer ?? null, argumentCompletionScope ?? null]),
    enabled: !extensionUiOpen && !readOnly,
    request: onGetArgumentCompletions,
    isOwnerCurrent,
  });
}

export function getEditorSuggestionSuffix(value: string, suggestion?: string | null): string {
  const normalizedSuggestion = suggestion?.trim() ?? "";
  if (!normalizedSuggestion || value.includes("\n") || !normalizedSuggestion.startsWith(value)) return "";
  return normalizedSuggestion.slice(value.length);
}

export function handleArgumentCompletionKey(
  event: KeyboardEvent<HTMLTextAreaElement>, completion: Completion,
  composing: boolean, recentlyComposed: boolean, acceptShortcut: boolean,
): boolean {
  if (composing) return false;
  if (event.key === "Escape" && completion.ownsEscape()) {
    event.preventDefault();
    completion.dismiss();
    return true;
  }
  if (recentlyComposed || !completion.visible) return false;
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    const delta = event.key === "ArrowDown" ? 1 : -1;
    completion.setIndex((current) => (current + delta + completion.items.length) % completion.items.length);
    return true;
  }
  const item = completion.items[completion.index];
  if ((event.key !== "Tab" && !acceptShortcut) || !item) return false;
  event.preventDefault();
  completion.apply(item);
  return true;
}

export function ArgumentCompletionOption({ item, active, onActivate, onHover }: {
  item: ArgumentCompletion;
  active: boolean;
  onActivate(): void;
  onHover(): void;
}) {
  return (
    <button type="button" role="option" aria-selected={active} onMouseDown={(event) => event.preventDefault()} onClick={onActivate} onMouseEnter={onHover}
      style={{ width: "100%", display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4,
        padding: "8px 10px", border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
        borderRadius: 7, background: active ? "var(--bg-selected)" : "var(--bg-panel)",
        color: "var(--text)", cursor: "pointer", textAlign: "left" }}>
      <span style={{ overflowWrap: "anywhere" }}>{item.label}</span>
      {item.description && <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{item.description}</span>}
    </button>
  );
}

export function ArgumentCompletionMenu({ completion, label, errorMessage }: {
  completion: Completion;
  label: string;
  errorMessage: string;
}) {
  return (
    <>
      {completion.error && <div role="status" style={{ color: "var(--error)", fontSize: 12 }}>{errorMessage}</div>}
      {completion.visible && (
        <div role="listbox" aria-label={label} style={{
          position: "absolute", left: 0, right: 0, bottom: "calc(100% + 8px)", zIndex: 121,
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8,
          boxShadow: "0 -6px 20px rgba(0,0,0,0.12)", maxHeight: "min(48vh, 360px)", overflowY: "auto", padding: 8,
        }}>
          {completion.items.map((item, index) => (
            <ArgumentCompletionOption key={`${item.value}:${index}`} item={item} active={index === completion.index}
              onActivate={() => completion.apply(item)} onHover={() => completion.setIndex(index)} />
          ))}
        </div>
      )}
    </>
  );
}
