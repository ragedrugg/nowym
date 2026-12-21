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

export interface LyricsWidgetLine {
  timeMs: number;
  text: string;
}

function htmlEscape(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!,
  );
}

/** Self-contained lyrics player. Telegram widgets have no network access, so all
 * lyrics and timing data are embedded in the document sent with the message. */
export function buildLyricsWidgetHtml(
  title: string,
  artist: string,
  lines: readonly LyricsWidgetLine[],
  initialProgressMs = 0,
): string {
  const payload = JSON.stringify({ lines, initialProgressMs }).replace(/</g, "\\u003c");
  const safeTitle = htmlEscape(title);
  const safeArtist = htmlEscape(artist);
  const rows = lines
    .map((line, index) => `<button class="l" data-i="${index}">${htmlEscape(line.text)}</button>`)
    .join("");
  return `<!doctype html><meta charset="utf-8"><style>
*{box-sizing:border-box}body{margin:0;padding:16px;background:var(--tg-theme-bg-color,#17212b);color:var(--tg-theme-text-color,#f5f5f5);font:15px system-ui,sans-serif}h1{font-size:18px;margin:0 0 3px}p{margin:0 0 12px;color:var(--tg-theme-hint-color,#8b9aaa);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.l{display:block;width:100%;border:0;background:transparent;color:inherit;text-align:left;padding:7px 8px;border-radius:8px;font:inherit;opacity:.65}.l.active{background:var(--tg-theme-button-color,#2aabee);color:var(--tg-theme-button-text-color,#fff);opacity:1}.empty{opacity:.6;padding:20px 8px;text-align:center}
</style><h1>${safeTitle}</h1><p>${safeArtist}</p><main>${rows || '<div class="empty">Текст песни не найден</div>'}</main><script>
const s=${payload}, els=[...document.querySelectorAll('.l')];let started=Date.now()-s.initialProgressMs, paused=false;
function draw(){const now=paused?s.initialProgressMs:Date.now()-started;let i=-1;for(let n=0;n<s.lines.length;n++)if(s.lines[n].timeMs<=now)i=n;els.forEach((e,n)=>e.classList.toggle('active',n===i));if(!paused)requestAnimationFrame(draw)}
els.forEach((e,n)=>e.onclick=()=>{s.initialProgressMs=s.lines[n].timeMs;started=Date.now()-s.initialProgressMs;paused=false;try{TelegramWidget.request('line:'+n)}catch{}});draw();
</script>`;
}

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
