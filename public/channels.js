(function () {
  "use strict";

  const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
  const botTokenPattern = /^\d{1,20}:[A-Za-z0-9_-]{20,100}$/;
  const incomingResults = {
    accepted: "Принято",
    duplicate: "Повтор распознан",
    ignored: "Заявка не создана",
    paused: "Приём приостановлен"
  };
  const gmailSyncResults = {
    ok: "Ярлык проверен",
    gmail_error: "Ошибка чтения Gmail",
    delivery_error: "Ошибка доставки в Ondo"
  };
  const errors = {
    unauthorized: "Сессия истекла. Войдите в Ondo снова.",
    forbidden: "Подключать каналы может владелец рабочего пространства.",
    workspace_access_denied: "У вас нет доступа к настройкам этого пространства.",
    invalid_bot_token: "Telegram не принял токен. Проверьте его у BotFather.",
    telegram_webhook_in_use: "У бота уже настроен приём сообщений в другом сервисе. Подключите отдельного бота для Ondo.",
    telegram_bot_in_use: "Этот бот уже используется. Для переподключения введите токен того же бота.",
    telegram_bot_mismatch: "Токен принадлежит другому боту. Введите токен подключённого бота.",
    telegram_unavailable: "Telegram временно недоступен. Попробуйте ещё раз.",
    email_already_connected: "Gmail уже подключён. Обновите статус, чтобы продолжить с текущим ключом.",
    connection_busy: "Подключение уже меняется. Обновите статус и попробуйте снова.",
    not_connected: "Канал ещё не подключён. Обновите статус и проверьте настройки."
  };
  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, variant = "subtle", handler) {
    const node = element("button", { class: `button ${variant}`, type: "button" }, label);
    if (handler) node.addEventListener("click", handler);
    return node;
  }

  function guide(label, url, variant = "subtle") {
    return element("a", { class: `button ${variant}`, href: url, target: "_blank", rel: "noopener noreferrer" }, label);
  }

  function metric(label) {
    const value = element("dd", {}, "—");
    return { value, item: element("div", {}, element("dt", {}, label), value) };
  }

  function channelCard(title, icon, intro, kind) {
    const status = element("span", { class: "channel-status" }, "Загружаем…");
    const deliveries = metric("Заявок принято");
    const recent = metric("Последняя заявка");
    const lastTest = metric("Пробная заявка");
    const intake = metric("Последнее входящее событие");
    const gmailSync = kind === "email" ? metric("Проверка ярлыка Gmail") : null;
    const facts = element("dl", { class: "channel-facts", hidden: "" }, deliveries.item, recent.item,
      lastTest.item, intake.item, gmailSync?.item || "");
    const controls = element("div", { class: "channel-actions" });
    const next = element("p", { class: "channel-next", hidden: "" });
    const card = element("section", { class: "channel-card", "data-channel": kind, "aria-labelledby": `channel-${kind}-title` },
      element("header", { class: "channel-card-head" },
        element("span", { class: "channel-icon", "aria-hidden": "true" }, icon),
        element("h3", { id: `channel-${kind}-title` }, title), status),
      element("p", { class: "channel-copy" }, intro), facts, next, controls);
    return { card, status, facts, deliveries, recent, lastTest, intake, gmailSync, controls, next };
  }

  function dateLabel(value) {
    const time = Date.parse(value);
    return Number.isFinite(time) ? dateFormat.format(time) : "";
  }

  function eventLabel(value, result) {
    const date = dateLabel(value);
    return date ? [date, result].filter(Boolean).join(" · ") : "Пока нет";
  }

  function viewStatus(channel, info, owner) {
    const received = dateLabel(info?.last_received_at);
    const lastTest = dateLabel(info?.last_test_at);
    const webResult = info?.last_webhook_result;
    const isGmail = Boolean(channel.gmailSync);
    const syncAt = Date.parse(info?.last_gmail_sync_at);
    const lastSync = Number.isFinite(syncAt);
    const syncResult = info?.last_gmail_sync_result;
    const latestArrival = Math.max(Date.parse(info?.last_received_at) || 0, Date.parse(info?.last_test_at) || 0);
    const [label, state, hint] = (() => {
      if (!info) return ["Не подключён", "idle", ""];
      if (!info.enabled) return ["На паузе", "paused", "Возобновите приём, чтобы доставить новые заявки. Провайдер повторит недоставленные события по своим правилам."];
      if (isGmail && lastSync && syncResult === "gmail_error") {
        return ["Сбой чтения Gmail", "warning", "Откройте «Выполнения» в Apps Script и проверьте доступ к Gmail и настройки ярлыка. Затем запустите syncOndoGmail вручную."];
      }
      if (isGmail && lastSync && syncResult === "delivery_error") {
        return ["Сбой доставки", "warning", "Откройте «Выполнения» в Apps Script и проверьте ONDO_ENDPOINT и ONDO_SECRET. Затем запустите syncOndoGmail вручную."];
      }
      if (isGmail && lastSync && Date.now() - Math.max(syncAt, latestArrival) > 20 * 60 * 1000) {
        return ["Давно не было проверки", "warning", "Проверьте расписание Apps Script, запустите syncOndoGmail вручную и обновите статус."];
      }
      if (received || lastTest) return [received ? "Приём включён" : "Проба получена", "ready",
        isGmail && !lastSync ? "Чтобы видеть проверки ярлыка без новых писем, обновите код Apps Script по инструкции и запустите syncOndoGmail." : ""];
      if (!isGmail) return ["Ждём сообщение", "waiting", webResult === "ignored"
        ? "Telegram связался с Ondo. Возьмите код в мастере запуска и отправьте его боту вместе с примером заявки в личном чате."
        : "Начните пробу в мастере запуска или проверьте вебхук Telegram."];
      if (lastSync && syncResult === "ok") return ["Ярлык проверяется", "ready",
        "Возьмите код в мастере запуска, отправьте письмо с кодом в теме и примените настроенный ярлык."];
      return ["Ждём проверку Gmail", "waiting", "Проверьте настройку ярлыка и обновите код Apps Script по инструкции. Запустите syncOndoGmail и обновите статус."];
    })();

    channel.status.textContent = label;
    channel.status.dataset.state = state;
    channel.facts.hidden = !info;
    channel.next.hidden = !owner || !hint;
    channel.next.textContent = owner ? hint : "";
    channel.deliveries.value.textContent = String(info?.received_count ?? 0);
    channel.recent.value.textContent = received || "Пока нет";
    channel.lastTest.value.textContent = lastTest || "Пока нет";
    channel.intake.value.textContent = eventLabel(info?.last_webhook_at, incomingResults[webResult]);
    if (channel.gmailSync) channel.gmailSync.value.textContent = eventLabel(info?.last_gmail_sync_at, gmailSyncResults[syncResult]);
  }

  function close() {
    activeDialog?.close();
  }

  async function call({ client, workspace, signal }, action, params = {}) {
    const config = window.ONDO_CONFIG;
    if (!config?.url || !config.key) throw new Error("request_failed");
    const { data, error } = await client.auth.getSession();
    const credential = data?.session?.access_token;
    if (error || !credential) throw new Error("unauthorized");
    const response = await fetch(new URL("/functions/v1/ondo-channels", config.url), {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, apikey: config.key, "Content-Type": "application/json" },
      body: JSON.stringify({ action, workspace_id: workspace.id, ...params }),
      signal
    });
    const result = await response.json();
    if (!response.ok || result?.error) {
      const code = result?.code || result?.error?.code || result?.error;
      throw new Error(typeof code === "string" ? code : "request_failed");
    }
    return result;
  }

  function open({ client, workspace, user, notify = () => {}, openLaunch }) {
    const config = window.ONDO_CONFIG;
    if (!client || !workspace?.id || !user?.id || !config?.url || !config.key) return;
    close();
    const owner = workspace.owner_id === user.id;
    const abort = new AbortController();
    let channels;
    let busy = false;

    const heading = element("h2", { id: "channels-title" }, "Каналы");
    const dismiss = element("button", { class: "close", type: "button", "aria-label": "Закрыть", autofocus: "" }, "×");
    const notice = element("p", { class: "channel-notice", role: "status", hidden: "" });
    const refresh = button("Обновить статус", "subtle", () => void run("status", {}, "Статусы обновлены"));
    const telegram = channelCard("Telegram", "➤", "Личные сообщения боту поступают в очередь с каналом «Telegram».", "telegram");
    const email = channelCard("Почта", "✉", "Письма, выбранные для передачи из Gmail, поступают в очередь с каналом «Почта».", "email");

    const telegramLink = guide("Открыть бота ↗", "https://t.me/BotFather");
    telegramLink.hidden = true;
    const telegramToggle = button("", "subtle", () => void setEnabled("telegram"));
    const emailToggle = button("", "subtle", () => void setEnabled("email"));
    const telegramTest = testButton("Telegram", "telegram");
    const gmailTest = testButton("Gmail", "email");
    telegram.controls.append(telegramLink, telegramTest, telegramToggle);
    email.controls.append(guide("Настройка Gmail ↗", "gmail-setup.html"), gmailTest, emailToggle);

    const token = element("input", {
      type: "password", name: "bot_token", required: "", maxlength: "160",
      autocomplete: "off", autocapitalize: "none", spellcheck: "false", placeholder: "Токен бота"
    });
    const telegramSubmit = element("button", { class: "button primary", type: "submit" }, "Подключить бота");
    const telegramSetupLabel = element("summary", {}, "Подключить бота");
    const telegramForm = element("form", { class: "stack channel-form", method: "post" },
      element("p", { class: "channel-copy" }, "Создайте отдельного бота у BotFather командой /newbot. Вставьте полученный токен в это поле."),
      element("label", {}, "Токен от BotFather", token),
      element("div", { class: "channel-actions" }, telegramSubmit, guide("BotFather ↗", "https://t.me/BotFather")));
    const telegramSetup = element("details", { class: "channel-setup", hidden: "" }, telegramSetupLabel, telegramForm);
    telegram.card.append(telegramSetup);

    const telegramProbeToken = element("input", {
      type: "password", name: "telegram_probe_token", required: "", maxlength: "121",
      autocomplete: "off", autocapitalize: "none", spellcheck: "false"
    });
    const telegramProbeSubmit = element("button", { class: "button subtle", type: "submit" }, "Проверить вебхук");
    const telegramProbeStatus = element("p", { class: "channel-probe-result", role: "status", hidden: "" });
    const telegramProbeForm = element("form", { class: "stack channel-form", method: "post" },
      element("p", { class: "channel-copy" }, "Введите токен подключённого бота. Ondo проверит адрес вебхука и очередь доставки в Telegram."),
      element("label", {}, "Токен подключённого бота", telegramProbeToken),
      element("div", { class: "channel-actions" }, telegramProbeSubmit), telegramProbeStatus);
    const telegramProbe = element("details", { class: "channel-setup", hidden: "" },
      element("summary", {}, "Проверить подключение в Telegram"), telegramProbeForm);
    telegram.card.append(telegramProbe);
    telegramProbe.addEventListener("toggle", () => { if (!telegramProbe.open) telegramProbeToken.value = ""; });

    const createKey = button("Создать ключ Gmail", "primary", () => void run("setup_email", {}, "Ключ Gmail создан"));
    const replaceKey = button("Выпустить новый ключ", "subtle", () => { emailConfirm.hidden = false; cancel.focus(); });
    const cancel = button("Отмена", "subtle", () => { emailConfirm.hidden = true; replaceKey.focus(); });
    const confirm = button("Заменить ключ", "primary", () => void run("setup_email", {}, "Ключ Gmail заменён"));
    const emailConfirm = element("div", { class: "channel-setup-panel", hidden: "" },
      element("p", {}, "После замены обновите ключ в скрипте Gmail. До этого письма перестанут поступать."),
      element("div", { class: "channel-actions" }, cancel, confirm));
    email.controls.append(createKey, replaceKey);

    const endpoint = element("input", { type: "text", readonly: "", "aria-label": "Адрес приёма писем", spellcheck: "false" });
    const key = element("input", { type: "password", readonly: "", "aria-label": "Ключ Gmail", autocomplete: "off", spellcheck: "false" });
    const keyToggle = button("Показать", "subtle", () => {
      const visible = key.type === "password";
      key.type = visible ? "text" : "password";
      keyToggle.textContent = visible ? "Скрыть" : "Показать";
      keyToggle.setAttribute("aria-pressed", String(visible));
    });
    keyToggle.setAttribute("aria-pressed", "false");
    const guideLabel = element("h4", { tabindex: "-1" }, "Вставьте адрес и ключ в скрипт Gmail");
    const credentials = element("section", { class: "channel-setup-panel", hidden: "" }, guideLabel,
      element("p", {}, "Скопируйте ключ до закрытия окна. Затем отправьте пробное письмо по инструкции и обновите статус канала."),
      element("label", { class: "channel-secret-label" }, "Адрес приёма писем", endpoint),
      button("Скопировать адрес", "subtle", () => void copy(endpoint, "Адрес скопирован")),
      element("label", { class: "channel-secret-label" }, "Ключ Gmail", key),
      element("div", { class: "channel-actions" }, button("Скопировать ключ", "subtle", () => void copy(key, "Ключ скопирован")), keyToggle));
    email.card.append(emailConfirm, credentials);

    const dialog = element("dialog", { class: "dialog drawer channel-dialog", "aria-labelledby": heading.id },
      element("header", { class: "dialog-head channel-head" },
        element("div", {}, element("p", { class: "overline" }, workspace.name), heading), dismiss),
      element("div", { class: "channel-intro" },
        element("p", { class: "channel-copy" }, "Подключённые каналы передают заявки в общую очередь. К ним применяются правила автоматизации вашего пространства."), refresh),
      !owner ? element("p", { class: "channel-copy channel-owner" }, "Подключениями управляет владелец пространства.") : "",
      notice, element("div", { class: "channel-grid" }, telegram.card, email.card));

    dismiss.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      abort.abort();
      token.value = "";
      telegramProbeToken.value = "";
      key.value = "";
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    telegramForm.addEventListener("submit", event => {
      event.preventDefault();
      if (!owner || busy) return;
      const botToken = token.value.trim();
      if (!botTokenPattern.test(botToken)) {
        show("Проверьте токен. BotFather выдаёт число, двоеточие и секретную часть.", true);
        token.focus();
        return;
      }
      token.value = "";
      void run("connect_telegram", { bot_token: botToken }, "Бот подключён. Отправьте ему пробное сообщение и обновите статус.");
    });

    telegramProbeForm.addEventListener("submit", event => {
      event.preventDefault();
      if (!owner || busy || !channels?.telegram) return;
      const botToken = telegramProbeToken.value.trim();
      if (!botTokenPattern.test(botToken)) {
        showTelegramProbe("Проверьте токен подключённого бота.", true);
        telegramProbeToken.focus();
        return;
      }
      telegramProbeToken.value = "";
      void run("diagnose_telegram", { bot_token: botToken });
    });

    function render() {
      const bot = channels?.telegram;
      const mail = channels?.email;
      if (channels) {
        viewStatus(telegram, bot, owner);
        viewStatus(email, mail, owner);
      } else {
        for (const card of [telegram, email]) card.status.textContent = busy ? "Загружаем…" : "Статус недоступен";
      }

      const username = /^@?([A-Za-z0-9_]+)$/.exec(bot?.username)?.[1];
      telegramLink.hidden = !username;
      if (username) {
        telegramLink.href = `https://t.me/${username}`;
        telegramLink.textContent = `Открыть @${username} ↗`;
      }

      telegramSetup.hidden = !owner || !channels;
      telegramProbe.hidden = !owner || !bot;
      telegramSetupLabel.textContent = bot ? "Переподключить бота" : "Подключить бота";
      telegramSubmit.textContent = bot ? "Переподключить" : "Подключить бота";
      telegramToggle.hidden = !owner || !bot;
      emailToggle.hidden = !owner || !mail;
      telegramTest.hidden = !owner || !bot?.enabled || typeof openLaunch !== "function";
      gmailTest.hidden = !owner || !mail?.enabled || typeof openLaunch !== "function";
      telegramToggle.textContent = bot?.enabled ? "Приостановить" : "Возобновить приём";
      emailToggle.textContent = mail?.enabled ? "Приостановить" : "Возобновить приём";
      telegramToggle.setAttribute("aria-label", telegramToggle.textContent + " Telegram");
      emailToggle.setAttribute("aria-label", emailToggle.textContent + " почты");
      createKey.hidden = !owner || !channels || Boolean(mail);
      replaceKey.hidden = !owner || !mail;
      for (const control of [refresh, token, telegramSubmit, telegramProbeToken, telegramProbeSubmit,
        telegramToggle, emailToggle, telegramTest, gmailTest, createKey, replaceKey, confirm]) {
        control.disabled = busy;
      }
    }

    function testButton(provider, channel) {
      const start = button("Пробная заявка", "subtle", () => {
        if (!owner || busy || !channels?.[channel]?.enabled || typeof openLaunch !== "function") return;
        dialog.close();
        openLaunch(channel);
      });
      start.hidden = true;
      start.setAttribute("aria-label", `Пробная заявка · ${provider}`);
      return start;
    }

    function show(text, danger = false) {
      notice.hidden = !text;
      notice.textContent = text;
      notice.classList.toggle("error", danger);
    }

    function showTelegramProbe(text, danger = false) {
      telegramProbeStatus.hidden = !text;
      telegramProbeStatus.textContent = text;
      telegramProbeStatus.classList.toggle("error", danger);
    }

    function showTelegramDiagnosis(diagnosis) {
      if (diagnosis?.state === "missing") {
        showTelegramProbe("В Telegram не настроен вебхук. Переподключите бота с текущим токеном в Ondo.", true);
      } else if (diagnosis?.state === "different_endpoint") {
        showTelegramProbe("Telegram отправляет сообщения по другому адресу. Проверьте подключение в другом сервисе и повторите настройку Ondo.", true);
      } else if (diagnosis?.state === "ready") {
        const pending = Number.isSafeInteger(diagnosis.pending_count) && diagnosis.pending_count >= 0
          ? `Ожидают доставки в Telegram: ${diagnosis.pending_count}.` : "";
        const lastError = dateLabel(diagnosis.last_error_at);
        const guidance = diagnosis.pending_count > 0
          ? "Проверьте, включён ли приём в Ondo, и обновите статус позже." : "";
        showTelegramProbe(["Вебхук Telegram направлен в это пространство.", pending,
          lastError && `Последняя ошибка по данным Telegram: ${lastError}.`, guidance].filter(Boolean).join(" "));
      } else {
        throw new Error("request_failed");
      }
    }

    async function run(action, params, success = "") {
      if (busy || (action !== "status" && !owner)) return;
      busy = true;
      if (action === "diagnose_telegram") {
        show("");
        showTelegramProbe("Проверяем вебхук Telegram…");
      } else {
        show(action === "status" ? "Проверяем состояние каналов…" : "Сохраняем подключение…");
      }
      render();
      try {
        const result = await call({ client, workspace, signal: abort.signal }, action, params);
        if (!dialog.open) return;
        if (!result?.channels || typeof result.channels !== "object") throw new Error("request_failed");
        channels = result.channels;
        if (action === "diagnose_telegram") showTelegramDiagnosis(result.telegram_diagnostic);
        if (action === "connect_telegram") {
          showTelegramProbe("");
          telegramSetup.open = false;
          telegramSetupLabel.focus();
        }
        if (action === "setup_email") {
          if (typeof result.endpoint !== "string" || typeof result.secret !== "string") throw new Error("request_failed");
          emailConfirm.hidden = true;
          key.type = "password";
          keyToggle.textContent = "Показать";
          keyToggle.setAttribute("aria-pressed", "false");
          endpoint.value = result.endpoint;
          key.value = result.secret;
          credentials.hidden = false;
          guideLabel.focus();
        }
        show(success);
      } catch (error) {
        if (!abort.signal.aborted && dialog.open) {
          if (action === "diagnose_telegram") {
            const message = Object.hasOwn(errors, error.message)
              ? errors[error.message] : "Не удалось проверить вебхук Telegram. Попробуйте снова.";
            showTelegramProbe(message, true);
          } else {
            const fallback = action === "status" ? "Не удалось получить статусы каналов. Попробуйте снова." : "Не удалось обновить подключение. Попробуйте снова.";
            show(Object.hasOwn(errors, error.message) ? errors[error.message] : fallback, true);
          }
        }
      } finally {
        busy = false;
        if (dialog.open) render();
      }
    }

    async function setEnabled(channel) {
      const current = channels?.[channel];
      if (!current) return;
      const enabled = !current.enabled;
      await run("set_enabled", { channel, enabled }, enabled ? "Приём возобновлён" : "Приём приостановлен");
    }

    async function copy(input, success) {
      try {
        await navigator.clipboard.writeText(input.value);
        show(success);
        notify(success);
      } catch {
        if (input === key && key.type === "password") keyToggle.click();
        input.focus();
        input.select();
        show("Скопируйте выделенное значение вручную.");
      }
    }

    activeDialog = dialog;
    document.body.append(dialog);
    dialog.showModal();
    void run("status", {});
  }

  window.OndoChannels = { open, close, call, errors };
})();
