"use client";

import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import {
  emptySessionDetailsSnapshot,
  ensureSessionCost,
  releaseSessionCost,
  retainSessionCost,
  ensureSessionPreview,
  ensureSessionUserQuestions,
  readSessionDetails,
  retrySessionUserQuestions,
  sessionDetailsKey,
  subscribeSessionDetails,
  type SessionDetailsRequest,
} from "@/lib/session-details-client";

interface Options {
  sessionId: string | null;
  sessionPath?: string;
  version?: string;
  costView?: SessionDetailsRequest["costView"];
  modelConfigRevision?: number;
  peer?: string;
  deviceId?: string;
  loadCost?: boolean;
  loadPreview?: boolean;
  loadUserQuestions?: boolean;
}

export function useSessionDetails({ sessionId, sessionPath, version = "", costView, peer, deviceId, modelConfigRevision, loadCost = false, loadPreview = false, loadUserQuestions = false }: Options) {
  const request = useMemo<SessionDetailsRequest | null>(
    () => sessionId ? { sessionId, ...(sessionPath ? { sessionPath } : {}), version, costView, peer, deviceId, modelConfigRevision } : null,
    [costView, deviceId, modelConfigRevision, peer, sessionId, sessionPath, version],
  );
  const key = request ? sessionDetailsKey(request) : "";
  const subscribe = useCallback((listener: () => void) => request ? subscribeSessionDetails(key, listener, request) : () => {}, [key, request]);
  const getSnapshot = useCallback(() => request ? readSessionDetails(key) : emptySessionDetailsSnapshot, [key, request]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, () => emptySessionDetailsSnapshot);

  useEffect(() => {
    if (!request || !loadCost) return;
    retainSessionCost(request);
    void ensureSessionCost(request);
    return () => releaseSessionCost(request);
  }, [loadCost, request]);
  useEffect(() => {
    if (!request || !loadPreview) return;
    void ensureSessionPreview(request);
  }, [loadPreview, request, snapshot.preview]);
  useEffect(() => {
    if (!request || !loadUserQuestions) return;
    void ensureSessionUserQuestions(request);
  }, [loadUserQuestions, request, snapshot.userQuestions]);

  const retryUserQuestions = useCallback(
    () => request ? retrySessionUserQuestions(request) : Promise.resolve([]),
    [request],
  );

  return { ...snapshot, retryUserQuestions };
}
