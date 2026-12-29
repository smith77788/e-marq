/** Запускає аудит і складає події потоку в стан екрана. */
import { useCallback, useEffect, useReducer, useRef } from "react";
import { authHeaders } from "@/lib/auth/ensureSession";
import { readSse } from "./sse";
import type {
  AuditEvent,
  AuditStageDetail,
  AuditStageId,
  AuditStageStatus,
  AuditVerdict,
} from "./types";

export type AuditStageState = { status: AuditStageStatus; detail: AuditStageDetail };
export type AuditState = {
  phase: "idle" | "running" | "done" | "error";
  stages: Partial<Record<AuditStageId, AuditStageState>>;
  verdict: AuditVerdict | null;
  error: string | null;
};

export const INITIAL_AUDIT_STATE: AuditState = {
  phase: "idle",
  stages: {},
  verdict: null,
  error: null,
};

export type AuditAction = AuditEvent | { type: "start" };

export function auditReducer(state: AuditState, action: AuditAction): AuditState {
  switch (action.type) {
    case "start":
      return { ...INITIAL_AUDIT_STATE, phase: "running" };
    case "stage":
      return {
        ...state,
        stages: {
          ...state.stages,
          [action.stage]: { status: action.status, detail: action.detail },
        },
      };
    case "verdict":
      return { ...state, phase: "done", verdict: action.verdict };
    case "error":
      return { ...state, phase: "error", error: action.message };
  }
}

export function useLiveAudit(tenantId: string | null) {
  const [state, dispatch] = useReducer(auditReducer, INITIAL_AUDIT_STATE);
  const controllerRef = useRef<AbortController | null>(null);

  const start = useCallback(async () => {
    if (!tenantId) return;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    dispatch({ type: "start" });
    try {
      const headers = await authHeaders();
      const res = await fetch("/api/audit/stream", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "text/event-stream" },
        body: JSON.stringify({ tenantId }),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        throw new Error(body?.error ?? "Не вдалося запустити аудит.");
      }
      let finished = false;
      for await (const event of readSse(res.body)) {
        if (controller.signal.aborted) return;
        dispatch(event);
        if (event.type !== "stage") finished = true;
      }
      if (!finished) throw new Error("Зв’язок перервався до завершення аудиту.");
    } catch (e) {
      if (controller.signal.aborted) return;
      const message =
        e instanceof TypeError
          ? "Немає зв’язку із сервером. Перевірте інтернет."
          : e instanceof Error
            ? e.message
            : String(e);
      dispatch({ type: "error", message });
    }
  }, [tenantId]);

  useEffect(() => {
    void start();
    return () => controllerRef.current?.abort();
  }, [start]);

  return { state, restart: start };
}
