import type { Bot } from "gramio";
import { richUiEnabled } from "../../../storage/settings.ts";
import type { Container } from "../../container.ts";
import { richUiScope } from "../../richUi.ts";
import { onCardRetryCallback, onLikeCallback, onLoadCallback } from "./callbacks.ts";
import { onChosenResult } from "./chosen.ts";
import { onInlineQuery } from "./query.ts";

export { type CardPosition, sendTrackToChat } from "./chat.ts";
export { chosenRichCardTrack, onChosenResult } from "./chosen.ts";
export { type EnsureResult, ensureFileId } from "./ensure.ts";
export { buildEmptyResults, injectRichSearchCards, injectTrackLinkCards } from "./query.ts";
export { buildChosenEditPayload, chatAudioExtras, EMPTY_ANSWER_PARAMS, parseTrackResultId } from "./shared.ts";

/** Ответ на inline-запрос и правки inline-сообщения уходят в API без chat_id — rich-оформление
 * для них определяет настройка rich_ui того, кто спросил/нажал (см. richUiScope).
 * Сбой чтения настройки не должен ронять выдачу/кнопку — считаем rich включённым. */
export async function richScopeFor<T>(
  container: Pick<Container, "getUserSettings">,
  userId: number,
  fn: () => T,
): Promise<T> {
  let enabled = true;
  try {
    enabled = richUiEnabled(await container.getUserSettings(userId));
  } catch {
    // как в richUiFetch: настройка неизвестна — оформляем
  }
  return richUiScope(enabled, fn);
}

export function registerInline(bot: Bot, container: Container): void {
  bot.inlineQuery(/[\s\S]*/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onInlineQuery(ctx as never, container)),
  );
  bot.chosenInlineResult(/[\s\S]*/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onChosenResult(ctx as never, container, bot)),
  );
  bot.callbackQuery(/^load:/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onLoadCallback(ctx as never, container, bot)),
  );
  bot.callbackQuery(/^like:/, (ctx) => onLikeCallback(ctx as never, container));
  bot.callbackQuery(/^crd:/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onCardRetryCallback(ctx as never, container, bot)),
  );
}
