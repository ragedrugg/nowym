/** HTML Widgets Bot API 10.4/10.5 helpers.
 *
 * yaebal exposes the generated methods through `bot.api`; keeping these small
 * wrappers here gives the bot a single typed boundary for widget calls and
 * avoids scattering `as never` casts through handlers.
 */
import type {
  AnswerWidgetQueryParams,
  EditMessageWidgetDataParams,
  EditSharedWidgetDataParams,
  SendSharedWidgetParams,
  SendWidgetParams,
} from "@yaebal/types";
import type { Message } from "yaebal";
import type { ApiBot } from "./types.ts";

export type WidgetMessage = Message;

export function sendWidget(bot: ApiBot, params: SendWidgetParams): Promise<WidgetMessage> {
  return bot.api.sendWidget(params);
}

export function sendSharedWidget(bot: ApiBot, params: SendSharedWidgetParams): Promise<WidgetMessage> {
  return bot.api.sendSharedWidget(params);
}

export function answerWidgetQuery(bot: ApiBot, params: AnswerWidgetQueryParams): Promise<boolean> {
  return bot.api.answerWidgetQuery(params);
}

export function editMessageWidgetData(bot: ApiBot, params: EditMessageWidgetDataParams): Promise<boolean> {
  return bot.api.editMessageWidgetData(params);
}

export function editSharedWidgetData(bot: ApiBot, params: EditSharedWidgetDataParams): Promise<boolean> {
  return bot.api.editSharedWidgetData(params);
}
