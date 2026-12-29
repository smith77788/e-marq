/** Кодування і розбір Server-Sent Events. */
import type { AuditEvent } from "./types";

export function encodeSse(event: AuditEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

/**
 * Читає SSE з fetch-відповіді. EventSource не підходить: він не вміє
 * надсилати заголовок Authorization, а токен у URL потрапив би в логи.
 */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<AuditEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      let end: number;
      while ((end = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const data = frame
          .split("\n")
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trimStart())
          .join("\n");
        if (data) yield JSON.parse(data) as AuditEvent;
      }
      if (done) return;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}
