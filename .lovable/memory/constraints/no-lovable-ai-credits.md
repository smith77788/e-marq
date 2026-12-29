---
name: no-lovable-ai-credits
description: Усі AI-виклики йдуть через src/lib/ai/router.ts; Lovable AI вимкнено за замовчуванням
type: constraint
---

# AI-виклики та кредити Lovable AI

Користувач попросив уникати платних функцій, що витрачають кредити Lovable AI. Тому Lovable AI —
останній у черзі провайдерів і працює лише з явним `ACOS_AI_ENABLED=1`. `ACOS_AI_DISABLED=1`
вимикає його в будь-якому разі.

## Як викликати AI

Лише через `runAiTask` з `@/lib/ai/router`. Не викликай API провайдерів напряму: роутер обирає
модель за задачею, перемикається на резервну і записує вартість на кожен магазин.

- Моделі та ціни: `src/lib/ai/models.ts`
- Провайдери та ключі: `src/lib/ai/providers.ts` (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`)
- Ліміти й облік: `src/lib/ai/meter.ts`

Роутер повертає `ok: false`, коли відповіді немає, тож завжди май детермінований fallback.

## Що НЕ є AI-витратами

`LOVABLE_API_KEY` також використовується як проксі для Resend (`src/lib/email/resendGateway.ts`,
`src/routes/api/email.*`) і Telegram (`src/routes/hooks/telegram.*`). `ACOS_AI_*` на них не діє.
