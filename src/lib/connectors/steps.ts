import { ConnectorError, toConnectorError } from "./errors";
import type { ActionOf, ConnectorAction, ConnectorActionKind } from "./types";

export type Step = { run: () => Promise<unknown>; undo: () => Promise<unknown> };

/**
 * Кілька змін як одна: якщо котрась не вдалася, попередні повертаються назад.
 * Коли повернути не вийшло або результат невідомий, кажемо про це прямо.
 */
export async function runSteps(steps: Step[], provider: string): Promise<void> {
  const done: Step[] = [];
  for (const step of steps) {
    try {
      await step.run();
      done.push(step);
    } catch (e) {
      const cause = toConnectorError(e, provider);
      // Невідомо, чи крок застосувався, тому скасовуємо і його.
      const toUndo = cause.code === "outcome_unknown" ? [...done, step] : done;
      try {
        for (const d of toUndo.reverse()) await d.undo();
      } catch (undoError) {
        throw new ConnectorError(
          "outcome_unknown",
          `Дію виконано частково, і повернути зміни не вдалося. ${cause.message}`,
          { provider, cause: undoError },
        );
      }
      throw cause.code === "outcome_unknown"
        ? new ConnectorError("rejected", `${cause.message} Зміни скасовано.`, { provider, cause })
        : cause;
    }
  }
}

export function unsupportedAction(label: string, kind: string): ConnectorError {
  return new ConnectorError("unsupported", `${label} не підтримує через API дію «${kind}».`);
}

export function isAction<K extends ConnectorActionKind>(
  action: ConnectorAction,
  kind: K,
): action is ActionOf<K> {
  return action.kind === kind;
}
