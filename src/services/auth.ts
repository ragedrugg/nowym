/** OAuth Device Flow для яндекса. Опрашивает /token, при успехе сохраняет
 * access+refresh в БД (зашифрованно).
 *
 * транспорт — DeviceAuthMixin из @dvxch/yandex-music (requestDeviceCode/
 * pollDeviceTokenOnce/refreshAccessToken); Client допускает пустой token в
 * конструкторе, а device-эндпоинты на oauth.yandex.ru его не требуют.
 * client_id/secret берём из settings (по умолчанию — публичный клиент Android-
 * приложения Я.Музыки). */
import { DeviceAuthError, type DeviceCode, Client as LibClient } from "@dvxch/yandex-music";
import { LOGIN_INTERNAL_FAILED } from "../bot/texts.ts";
import { sleep } from "../infra/async.ts";
import { getLogger } from "../infra/logging.ts";
import { getSettings } from "../settings.ts";
import type { UsersDb } from "../storage/users.ts";

const log = getLogger("auth");

const AUTH_TIMEOUT_SEC = 300; // 5 мин, даже если сервер даёт больше
const SLOW_DOWN_STEP_MS = 5000; // RFC 8628 §3.5: на slow_down интервал растёт на 5 с

export type OnSuccess = (userId: number) => void | Promise<void>;
export type OnFailure = (userId: number, reason: string) => void | Promise<void>;

export interface DeviceAuthState {
  userId: number;
  verificationUrl: string;
  userCode: string;
  expiresIn: number;
  /** завершается, когда poll-цикл закончился (успех/отказ/таймаут/отмена). */
  done: Promise<void>;
}

interface ActiveAuth {
  state: DeviceAuthState;
  deadline: number;
  cancelled: boolean;
}

/** транспортный срез Client'а, нужный для device-flow — внедряемый ради тестов
 * (фейк без реальных запросов на oauth.yandex.ru). */
export type DeviceAuthTransport = Pick<LibClient, "requestDeviceCode" | "pollDeviceTokenOnce" | "refreshAccessToken">;

/** часы/пауза поллинга — внедряются в тестах, чтобы не ждать реальные секунды. */
export interface AuthClock {
  sleepFn: (ms: number) => Promise<void>;
  now: () => number;
}

export class AuthService {
  private starting = new Map<number, symbol>();
  private active = new Map<number, ActiveAuth>();

  private usersDb: UsersDb;
  private lib: DeviceAuthTransport;
  private clock: AuthClock;

  constructor(
    usersDb: UsersDb,
    // без токена: только device-flow эндпоинты, не привязаны к аккаунту.
    lib: DeviceAuthTransport = new LibClient(),
    clock: AuthClock = { sleepFn: (ms) => sleep(ms), now: Date.now },
  ) {
    this.usersDb = usersDb;
    this.lib = lib;
    this.clock = clock;
  }

  /** null — ошибка запуска, undefined — запрос отменён или заменён более новым. */
  async startDeviceAuth(
    userId: number,
    onSuccess: OnSuccess,
    onFailure: OnFailure,
  ): Promise<DeviceAuthState | null | undefined> {
    this.cancelAuth(userId);
    const s = getSettings();
    const request = Symbol();
    this.starting.set(userId, request);
    let code: DeviceCode;
    try {
      code = await this.lib.requestDeviceCode(undefined, "мойва", s.YANDEX_OAUTH_CLIENT_ID);
      if (this.starting.get(userId) !== request) return undefined;
      if (!code.deviceCode || !code.userCode || !code.verificationUrl) {
        log.error(`device code не получен для ${userId}: пустой ответ`);
        return null;
      }
    } catch (e) {
      if (this.starting.get(userId) !== request) return undefined;
      log.error(`device code не получен для ${userId}: ${e}`);
      return null;
    } finally {
      if (this.starting.get(userId) === request) this.starting.delete(userId);
    }

    const expiresIn = Math.min(code.expiresIn ?? AUTH_TIMEOUT_SEC, AUTH_TIMEOUT_SEC);
    if (expiresIn <= 0) return null;
    const entry: ActiveAuth = {
      deadline: this.clock.now() + expiresIn * 1000,
      cancelled: false,
      state: {
        userId,
        verificationUrl: code.verificationUrl ?? "",
        userCode: code.userCode ?? "",
        expiresIn,
        done: Promise.resolve(),
      },
    };
    // pollLoop может упасть на usersDb.save (БД моргнула в момент успешного
    // логина) — единственный путь, не обёрнутый в try/catch внутри pollLoop.
    // .done никто не awaitит, без catch это unhandledRejection, а юзер молча
    // зависает на экране «введи код» — зовём onFailure и тут, как во всех
    // остальных ветках отказа внутри pollLoop.
    entry.state.done = this.pollLoop(entry, code, onSuccess, onFailure).catch(async (e) => {
      if (entry.cancelled) return;
      log.error(`pollLoop упал для ${userId}: ${e}`);
      try {
        await onFailure(userId, LOGIN_INTERNAL_FAILED);
      } catch {
        // ignore — мы и так уже в catch-ветке отказавшего pollLoop
      }
    });
    this.active.set(userId, entry);
    log.info(`device flow стартовал для ${userId}`);
    return entry.state;
  }

  cancelAuth(userId: number): boolean {
    if (this.starting.delete(userId)) return true;
    const entry = this.active.get(userId);
    if (entry && !entry.cancelled) {
      entry.cancelled = true;
      this.active.delete(userId);
      return true;
    }
    return false;
  }

  isPending(userId: number): boolean {
    const entry = this.active.get(userId);
    return entry !== undefined && !entry.cancelled;
  }

  getState(userId: number): DeviceAuthState | null {
    const entry = this.active.get(userId);
    if (!entry) return null;
    return { ...entry.state, expiresIn: Math.max(0, Math.ceil((entry.deadline - this.clock.now()) / 1000)) };
  }

  /** обновляет access через refresh (OAuth2 refresh grant), сохраняет в БД. */
  async refreshToken(userId: number, refreshToken: string): Promise<string | null> {
    const s = getSettings();
    try {
      const token = await this.lib.refreshAccessToken(
        refreshToken,
        s.YANDEX_OAUTH_CLIENT_ID,
        s.YANDEX_OAUTH_CLIENT_SECRET,
      );
      // accessToken в либе необязателен: ответ без него — не токен; старую рабочую
      // пару им не затираем, считаем refresh не удавшимся
      if (!token.accessToken) throw new Error("ответ refresh без access_token");
      await this.usersDb.save(userId, token.accessToken, token.refreshToken || refreshToken, token.expiresIn ?? null);
      log.info(`access обновлён для ${userId}`);
      return token.accessToken;
    } catch (e) {
      log.warning(`refresh для ${userId} не сработал: ${e}`);
      return null;
    }
  }

  private async pollLoop(
    entry: ActiveAuth,
    code: DeviceCode,
    onSuccess: OnSuccess,
    onFailure: OnFailure,
  ): Promise<void> {
    const userId = entry.state.userId;
    const s = getSettings();
    let interval = Math.max(code.interval ?? 5, 3) * 1000;
    const deadline = entry.deadline;

    try {
      while (true) {
        await this.clock.sleepFn(Math.min(interval, Math.max(0, deadline - this.clock.now())));
        if (entry.cancelled) {
          log.info(`авторизация отменена ${userId}`);
          return;
        }
        if (this.clock.now() >= deadline) {
          log.info(`таймаут авторизации ${userId}`);
          await onFailure(userId, "timeout");
          return;
        }

        // 'pending' = юзер ещё не подтвердил → опрашиваем дальше тем же интервалом;
        // 'slow_down' → дальше реже. прочие ошибки (expired/denied/не распарсился
        // ответ) библиотека бросает как DeviceAuthError — ловим ниже.
        let outcome: Awaited<ReturnType<DeviceAuthTransport["pollDeviceTokenOnce"]>>;
        try {
          outcome = await this.lib.pollDeviceTokenOnce(
            code.deviceCode!,
            s.YANDEX_OAUTH_CLIENT_ID,
            s.YANDEX_OAUTH_CLIENT_SECRET,
          );
        } catch (e) {
          if (entry.cancelled) return;
          const reason = e instanceof DeviceAuthError ? e.message : String(e);
          log.warning(`DeviceAuthError ${userId}: ${reason}`);
          await onFailure(userId, reason);
          return;
        }
        if (outcome === "pending") continue;
        if (outcome === "slow_down") {
          interval += SLOW_DOWN_STEP_MS;
          log.info(`slow_down ${userId}: интервал ${interval} мс`);
          continue;
        }
        const token = outcome;
        // logout/«отмена» могли прийти, пока poll был в полёте — токен не сохраняем.
        if (entry.cancelled) {
          log.info(`авторизация отменена ${userId} (токен пришёл после отмены)`);
          return;
        }

        if (!token.accessToken) {
          log.error(`device flow для ${userId}: ответ без access_token`);
          await onFailure(userId, LOGIN_INTERNAL_FAILED);
          return;
        }
        await this.usersDb.save(userId, token.accessToken, token.refreshToken ?? null, token.expiresIn ?? null);
        if (entry.cancelled) return;
        log.info(`авторизация ок для ${userId}`);
        await onSuccess(userId);
        return;
      }
    } finally {
      // снимаем только свою запись — параллельный start мог заменить новой
      if (this.active.get(userId) === entry) this.active.delete(userId);
    }
  }
}
