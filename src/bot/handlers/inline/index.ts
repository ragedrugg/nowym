import { richUiEnabled } from "../../../storage/settings.ts";
import type { Container } from "../../container.ts";
import { richUiScope } from "../../richUi.ts";
import { type AppBot, tgUserOf } from "../../types.ts";
import { onCardRetryCallback, onLikeCallback, onLoadCallback } from "./callbacks.ts";
import { onChosenResult } from "./chosen.ts";
import { onInlineQuery } from "./query.ts";

export { type CardPosition, sendTrackToChat } from "./chat.ts";
export { chosenRichCardTrack, onChosenResult } from "./chosen.ts";
export { type EnsureResult, ensureFileId } from "./ensure.ts";
export { buildEmptyResults, injectRichSearchCards, injectTrackLinkCards } from "./query.ts";
export { buildChosenEditPayload, chatAudioExtras, EMPTY_ANSWER_PARAMS, parseTrackResultId } from "./shared.ts";

type AnswerParams = string | { text?: string; show_alert?: boolean };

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

/** Граница фреймворка: контекст yaebal несёт сырые поля Bot API (snake_case:
 * result_id, inline_message_id, from.first_name), а обработчики ниже работают с
 * нейтральными camelCase-формами — маппинг ровно здесь и больше нигде. */
export function registerInline(bot: AppBot, container: Container): void {
  // у yaebal нет inlineQuery()/chosenInlineResult()-роутеров; GramIO-регэксп /[\s\S]*/ матчил всё
  bot.on("inline_query", (ctx) =>
    richScopeFor(container, ctx.from.id, () =>
      onInlineQuery(
        {
          from: tgUserOf(ctx.from),
          query: ctx.query,
          offset: ctx.offset,
          answer: (results, params) => ctx.answer(results as never, params as never),
        },
        container,
      ),
    ),
  );
  bot.on("chosen_inline_result", (ctx) =>
    richScopeFor(container, ctx.from.id, () =>
      onChosenResult(
        {
          from: tgUserOf(ctx.from),
          resultId: ctx.result_id,
          inlineMessageId: ctx.inline_message_id ?? null,
          query: ctx.query,
        },
        container,
        bot,
      ),
    ),
  );
  const cb = (ctx: {
    from: { id: number };
    data?: string;
    inline_message_id?: string;
    answer(params?: AnswerParams): Promise<unknown>;
  }) => ({
    from: { id: ctx.from.id },
    data: ctx.data ?? "",
    inlineMessageId: ctx.inline_message_id ?? null,
    answer: (params?: AnswerParams) => ctx.answer(params as never),
  });
  bot.callbackQuery(/^load:/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onLoadCallback(cb(ctx), container, bot)),
  );
  bot.callbackQuery(/^like:/, (ctx) => onLikeCallback(cb(ctx), container));
  bot.callbackQuery(/^crd:/, (ctx) =>
    richScopeFor(container, ctx.from.id, () => onCardRetryCallback(cb(ctx), container, bot)),
  );
}
