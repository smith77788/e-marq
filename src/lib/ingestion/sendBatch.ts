import { ensureAuthenticatedSession } from "@/lib/auth/ensureSession";
import { fetchWithTimeout, parseJsonResponse } from "@/lib/async/withTimeout";
import type { IngestionRequest, IngestionResponse } from "./protocol";

const ATTEMPTS = 4;

/** Batches are idempotent, so a lost response or a 5xx is simply sent again. */
export async function sendIngestion(request: IngestionRequest): Promise<IngestionResponse> {
  let lastError = "";
  // "start" creates a job each time, so it is not repeated.
  const attempts = request.action === "start" ? 1 : ATTEMPTS;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    try {
      const { session } = await ensureAuthenticatedSession();
      const response = await fetchWithTimeout(
        "/api/ingestion",
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify(request),
        },
        60_000,
      );
      const body = await parseJsonResponse<IngestionResponse>(response);
      if (response.ok) return body;
      lastError = ("error" in body && body.error) || `HTTP ${response.status}`;
      if (response.status < 500 || response.status === 503) break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }
  return { ok: false, error: lastError };
}
