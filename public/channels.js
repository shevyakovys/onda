(function () {
  "use strict";

  const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
  const errors = {
    unauthorized: "Сессия истекла. Войдите в Ondo снова.",
    forbidden: "Подключать каналы может владелец рабочего пространства.",
    workspace_access_denied: "У вас нет доступа к настройкам этого пространства.",
    invalid_bot_token: "Telegram не принял токен. Проверьте его у BotFather.",
    telegram_webhook_in_use: "У бота уже настроен приём сообщений в другом сервисе. Подключите отдельного бота для Ondo.",
    telegram_bot_in_use: "Этот бот уже используется. Для переподключения введите токен того же бота.",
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
    const facts = element("dl", { class: "channel-facts", hidden: "" }, deliveries.item, recent.item);
    const controls = element("div", { class: "channel-actions" });
    const test = element("p", { class: "channel-next", hidden: "" }, kind === "telegram"
      ? "Отправьте боту пробное сообщение в личном чате и обновите статус."
      : "После установки скрипта отправьте тестовое письмо и обновите статус.");
    const card = element("section", { class: "channel-card", "data-channel": kind, "aria-labelledby": `channel-${kind}-title` },
      element("header", { class: "channel-card-head" },
        element("span", { class: "channel-icon", "aria-hidden": "true" }, icon),
        element("h3", { id: `channel-${kind}-title` }, title), status),
      element("p", { class: "channel-copy" }, intro), facts, test, controls);
    return { card, status, facts, deliveries, recent, controls, test };
  }

  function viewStatus(channel, info, waiting) {
    const received = info?.last_received_at && new Date(info.last_received_at);
    const hasDelivery = Boolean(received && Number.isFinite(received.getTime()));
    channel.status.textContent = !info ? "Не подключён" : !info.enabled ? "На паузе" : hasDelivery ? "Приём включён" : waiting;
    channel.status.dataset.state = !info ? "idle" : !info.enabled ? "paused" : hasDelivery ? "ready" : "waiting";
    channel.facts.hidden = !info;
    channel.test.hidden = !info?.enabled || hasDelivery;
    channel.deliveries.value.textContent = String(info?.received_count ?? 0);
    channel.recent.value.textContent = hasDelivery ? dateFormat.format(received) : "Пока нет";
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

  function open({ client, workspace, user, notify = () => {} }) {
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
    telegram.controls.append(telegramLink, telegramToggle);
    email.controls.append(guide("Настройка Gmail ↗", "gmail-setup.html"), emailToggle);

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
      key.value = "";
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    telegramForm.addEventListener("submit", event => {
      event.preventDefault();
      if (!owner || busy) return;
      const botToken = token.value.trim();
      if (!/^\d{5,20}:[A-Za-z0-9_-]{20,}$/.test(botToken)) {
        show("Проверьте токен. BotFather выдаёт число, двоеточие и секретную часть.", true);
        token.focus();
        return;
      }
      token.value = "";
      void run("connect_telegram", { bot_token: botToken }, "Бот подключён. Отправьте ему пробное сообщение и обновите статус.");
    });

    function render() {
      const bot = channels?.telegram;
      const mail = channels?.email;
      if (channels) {
        viewStatus(telegram, bot, "Ждём сообщение");
        viewStatus(email, mail, "Ждём письмо");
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
      telegramSetupLabel.textContent = bot ? "Переподключить бота" : "Подключить бота";
      telegramSubmit.textContent = bot ? "Переподключить" : "Подключить бота";
      telegramToggle.hidden = !owner || !bot;
      emailToggle.hidden = !owner || !mail;
      telegramToggle.textContent = bot?.enabled ? "Приостановить" : "Возобновить приём";
      emailToggle.textContent = mail?.enabled ? "Приостановить" : "Возобновить приём";
      telegramToggle.setAttribute("aria-label", telegramToggle.textContent + " Telegram");
      emailToggle.setAttribute("aria-label", emailToggle.textContent + " почты");
      createKey.hidden = !owner || !channels || Boolean(mail);
      replaceKey.hidden = !owner || !mail;
      for (const control of [refresh, token, telegramSubmit, telegramToggle, emailToggle, createKey, replaceKey, confirm]) {
        control.disabled = busy;
      }
    }

    function show(text, danger = false) {
      notice.hidden = !text;
      notice.textContent = text;
      notice.classList.toggle("error", danger);
    }

    async function run(action, params, success = "") {
      if (busy || (action !== "status" && !owner)) return;
      busy = true;
      show(action === "status" ? "Проверяем состояние каналов…" : "Сохраняем подключение…");
      render();
      try {
        const result = await call({ client, workspace, signal: abort.signal }, action, params);
        if (!dialog.open) return;
        if (!result?.channels || typeof result.channels !== "object") throw new Error("request_failed");
        channels = result.channels;
        if (action === "connect_telegram") {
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
          const fallback = action === "status" ? "Не удалось получить статусы каналов. Попробуйте снова." : "Не удалось обновить подключение. Попробуйте снова.";
          show(Object.hasOwn(errors, error.message) ? errors[error.message] : fallback, true);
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
