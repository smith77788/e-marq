/** Browser side of the one-click demo. */
import { z } from "zod";
import { supabase } from "@/integrations/supabase/client";
import { authHeaders } from "@/lib/auth/ensureSession";

const responseSchema = z.object({ tenant_id: z.string().uuid() });

/**
 * Gives a visitor without an account an anonymous session. Returns false when
 * the project has anonymous sign-ins turned off, so the caller can fall back to
 * registration.
 */
export async function ensureDemoSession(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  if (data.session) return true;
  const { error } = await supabase.auth.signInAnonymously();
  if (error) console.warn("[demo] anonymous sign-in unavailable:", error.message);
  return !error;
}

/** Opens the user's demo workspace and returns its id. */
export async function startDemo({ reset = false } = {}): Promise<string> {
  const response = await fetch("/api/demo/start", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(await authHeaders()) },
    body: JSON.stringify({ reset }),
  });
  if (response.status === 429) {
    throw new Error("Забагато спроб поспіль. Зачекайте хвилину й натисніть ще раз.");
  }
  if (!response.ok) {
    throw new Error("Не вдалося підготувати демо-магазин. Спробуйте ще раз.");
  }
  return responseSchema.parse(await response.json()).tenant_id;
}
