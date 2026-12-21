/** Default HTML Widget query handling.
 *
 * A widget query has a strict 15-second answer deadline. Until a concrete
 * widget action claims a query, acknowledge it with an empty response so an
 * older/newer widget cannot leave a client-side spinner running forever.
 */
import type { SharedWidgetQuery, WidgetQuery } from "@yaebal/types";
import type { AppBot } from "../types.ts";
import { answerWidgetQuery } from "../widgets.ts";

type WidgetContext = {
  widgetQuery?: WidgetQuery | SharedWidgetQuery;
  api: Parameters<typeof answerWidgetQuery>[0]["api"];
};

export function registerWidgetHandlers(bot: AppBot): void {
  const acknowledge = async (ctx: WidgetContext): Promise<void> => {
    const query = ctx.widgetQuery;
    if (!query) return;
    // Widget requests are intentionally tiny; the client uses the answer only
    // as a delivery acknowledgement while the widget updates its own view.
    await answerWidgetQuery(
      { api: ctx.api },
      { widget_query_id: query.id, data: query.data.startsWith("line:") ? "ok" : undefined },
    );
  };

  bot.on("widget_query", acknowledge);
  bot.on("shared_widget_query", acknowledge);
}
