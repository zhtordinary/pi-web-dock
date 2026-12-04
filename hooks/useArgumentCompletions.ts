"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { SlashCommandInfo } from "./useAgentSession";

export type ArgumentCompletion = { value: string; label: string; description?: string };

export function argumentCompletionTarget(value: string, caret: number) {
  const before = value.slice(0, caret);
  const leading = before.length - before.trimStart().length;
  const command = before.trimStart();
  if (!command.startsWith("/")) return null;
  const separator = command.indexOf(" ");
  if (separator <= 1) return null;
  return { name: command.slice(1, separator), prefix: command.slice(separator + 1), start: leading + separator + 1, end: caret };
}

function snapshot(textarea: HTMLTextAreaElement, owner: string): string {
  return JSON.stringify([textarea.value, textarea.selectionStart, textarea.selectionEnd, owner]);
}

export function useArgumentCompletions(options: {
  value: string;
  owner: string;
  enabled: boolean;
  composing: RefObject<boolean>;
  textarea: RefObject<HTMLTextAreaElement | null>;
  commands?: SlashCommandInfo[];
  request?: (name: string, prefix: string, signal: AbortSignal) => Promise<ArgumentCompletion[] | null>;
  isOwnerCurrent(): boolean;
  onApply(value: string): void;
}) {
  const { value, owner, enabled, composing, textarea, commands, request, isOwnerCurrent, onApply } = options;
  const ownerRef = useRef(owner);
  ownerRef.current = owner;
  const [result, setResult] = useState<{ snapshot: string; items: ArgumentCompletion[] } | null>(null);
  const [index, setIndex] = useState(0);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const pending = useRef<string | null>(null);
  const suppressed = useRef<string | null>(null);
  const generation = useRef(0);

  useEffect(() => { setError(false); }, [owner, enabled]);

  const invalidate = useCallback((edited = false) => {
    generation.current += 1;
    controller.current?.abort();
    controller.current = null;
    pending.current = null;
    if (edited) suppressed.current = null;
    setResult(null);
    setError(false);
    setRevision((current) => current + 1);
  }, []);

  useEffect(() => {
    const element = textarea.current;
    if (!enabled || !isOwnerCurrent() || composing.current || !request || !element || element.selectionStart !== element.selectionEnd) return;
    const current = snapshot(element, owner);
    if (current === suppressed.current) return;
    const target = argumentCompletionTarget(value, element.selectionStart);
    if (!target || !commands?.some((command) => command.source === "extension" && command.name === target.name)) return;
    const id = ++generation.current;
    const abort = new AbortController();
    controller.current = abort;
    pending.current = current;
    const timer = window.setTimeout(() => {
      void request(target.name, target.prefix, abort.signal).then((items) => {
        const currentElement = textarea.current;
        if (id !== generation.current || abort.signal.aborted || !isOwnerCurrent() || composing.current || !currentElement
          || snapshot(currentElement, ownerRef.current) !== current) return;
        pending.current = null;
        controller.current = null;
        setResult(items?.length ? { snapshot: current, items } : null);
        setIndex(0);
      }).catch(() => {
        if (id === generation.current && !abort.signal.aborted && isOwnerCurrent()) {
          pending.current = null; controller.current = null; setResult(null); setError(true);
        }
      });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      abort.abort();
      if (controller.current === abort) { controller.current = null; pending.current = null; }
    };
  }, [value, owner, enabled, composing, textarea, commands, request, isOwnerCurrent, revision]);

  const current = textarea.current ? snapshot(textarea.current, owner) : null;
  const visible = Boolean(enabled && isOwnerCurrent() && !composing.current && current && result?.snapshot === current && result.items.length);
  const ownsEscape = () => {
    const active = textarea.current ? snapshot(textarea.current, ownerRef.current) : null;
    return Boolean(enabled && isOwnerCurrent() && !composing.current && active
      && (result?.snapshot === active && result.items.length > 0 || pending.current === active && active !== suppressed.current));
  };
  const dismiss = useCallback(() => {
    if (textarea.current) suppressed.current = snapshot(textarea.current, ownerRef.current);
    invalidate();
  }, [textarea, invalidate]);
  const apply = useCallback((item: ArgumentCompletion) => {
    const element = textarea.current;
    if (!enabled || composing.current || !element || !result || !isOwnerCurrent() || element.selectionStart !== element.selectionEnd
      || result.snapshot !== snapshot(element, ownerRef.current)) return;
    const target = argumentCompletionTarget(element.value, element.selectionStart);
    if (!target) return;
    element.setRangeText(item.value, target.start, target.end, "end");
    element.dispatchEvent(new Event("input", { bubbles: true }));
    suppressed.current = snapshot(element, ownerRef.current);
    setResult(null);
    onApply(element.value);
    element.focus();
  }, [textarea, result, enabled, composing, isOwnerCurrent, onApply]);

  return { items: visible ? result?.items ?? [] : [], visible, error: enabled && isOwnerCurrent() && error, ownsEscape, index, setIndex, invalidate, dismiss, apply };
}
