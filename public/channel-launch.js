(function () {
  "use strict";

  const providerNames = { telegram: "Telegram", email: "Gmail" };
  const leadStatuses = { new: "Новая", work: "В работе", won: "Успешно", lost: "Закрыта" };
  const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, run, variant = "subtle") {
    const node = element("button", { class: `button ${variant}`, type: "button" }, label);
    node.addEventListener("click", run);
    return node;
  }

  function guide(label, url) {
    return element("a", { class: "button subtle", href: url, target: "_blank", rel: "noopener noreferrer" }, label);
  }

  function formatted(value) {
    const date = new Date(value || NaN);
    return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date);
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, channel, back, openLead, openRules, openChannels }) {
    if (!client || !workspace?.id || !user?.id || workspace.owner_id !== user.id ||
      !Object.hasOwn(providerNames, channel)) return;
    close();

    const telegram = channel === "telegram";
    const provider = providerNames[channel];
    const channelApi = window.OndoChannels;
    const controller = new AbortController();
    const heading = element("h2", { id: "channel-launch-title" }, `Запуск ${provider}`);
    const pane = element("div", { class: "quote-launch-pane channel-launch-pane" });
    const notice = element("p", { class: "quote-launch-notice", role: "status", hidden: "" });
    const actionRow = element("div", { class: "quote-launch-actions" });
    const steps = ["Подключение", "Пробная заявка", "Результат"].map(label => element("li", {}, label));
    const progress = element("ol", { class: "quote-launch-progress", "aria-label": "Этапы запуска" }, ...steps);
    const dismiss = button("Закрыть", close);
    dismiss.setAttribute("autofocus", "");
    const dialog = element("dialog", { class: "dialog quote-launch channel-launch", "aria-labelledby": heading.id },
      element("header", { class: "quote-launch-header" },
        element("div", {}, element("p", { class: "overline" }, workspace.name), heading), dismiss),
      progress, pane, notice, actionRow);

    let connection;
    let test;
    let credentials;
    let credentialsOpen = false;
    let credentialsVisible = false;
    let busy = false;
    let loaded = false;
    let timer;

    function show(message = "", kind = "info") {
      notice.hidden = !message;
      notice.dataset.kind = kind;
      notice.textContent = message;
    }

    function go(label, action, arg) {
      if (typeof action !== "function") return "";
      return button(label, () => {
        close();
        action(arg);
      });
    }

    function pending() {
      return Boolean(test?.code && !test.completed_at && new Date(test.expires_at).getTime() > Date.now());
    }

    function setBusy(value, quiet) {
      busy = value;
      if (quiet) return;
      pane.setAttribute("aria-busy", String(value));
      for (const control of dialog.querySelectorAll("[data-channel-operation]")) control.disabled = value;
    }

    function operation(control) {
      control.setAttribute("data-channel-operation", "");
      control.disabled = busy;
      return control;
    }

    function title(label) {
      const node = element("h3", { tabindex: "-1" }, label);
      pane.append(node);
      return node;
    }

    function hint(text) {
      return element("p", { class: "quote-launch-hint" }, text);
    }

    function render(focus = false) {
      pane.replaceChildren();
      actionRow.replaceChildren();
      const step = !loaded ? -1 : !connection?.enabled ? 0 : test?.completed_at ? 2 : 1;
      progress.hidden = step < 0;
      steps.forEach((item, index) => {
        item.dataset.complete = String(index < step);
        if (index === step) item.setAttribute("aria-current", "step");
        else item.removeAttribute("aria-current");
      });

      let focusTarget;
      if (!loaded) {
        focusTarget = title(busy ? "Проверяем подключение" : "Статус подключения недоступен");
        if (!busy) actionRow.append(operation(button("Повторить", () => void load(), "primary")));
      } else if (step === 0) {
        focusTarget = renderSetup();
      } else {
        focusTarget = step === 1 ? renderTest() : renderResult();
        if (!telegram) pane.append(renderGmailSetup());
      }

      actionRow.append(go("Назад к каналам", back));
      if (focus) focusTarget?.focus();
    }

    function renderSetup() {
      if (connection) {
        const node = title("Приём заявок на паузе");
        pane.append(hint(`Возобновите приём из ${provider}, чтобы проверить канал.`));
        actionRow.append(operation(button("Возобновить приём", () => void configure("set_enabled", { channel, enabled: true }), "primary")));
        return node;
      }

      if (!telegram) {
        const node = title("Подключите почтовый ящик");
        pane.append(hint("Создайте ключ приёма писем. Затем добавьте адрес и ключ в Google Apps Script и укажите ярлык заявок."));
        actionRow.append(operation(button("Создать ключ Gmail", () => void configure("setup_email", { only_if_missing: true }), "primary")),
          guide("Инструкция Gmail ↗", "gmail-setup.html"));
        return node;
      }

      const node = title("Подключите бота");
      const token = operation(element("input", { type: "password", id: "channel-launch-token", required: "",
        maxlength: "121", autocomplete: "off", autocapitalize: "none", spellcheck: "false" }));
      const submit = operation(element("button", { type: "submit", class: "button primary" }, "Подключить бота"));
      const form = element("form", { class: "channel-launch-form", method: "post" },
        hint("Создайте отдельного бота у BotFather командой /newbot и вставьте полученный токен."),
        element("label", { for: token.id }, "Токен от BotFather"), token,
        element("div", { class: "channel-launch-controls" }, submit, guide("Открыть BotFather ↗", "https://t.me/BotFather")));
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (busy) return;
        const botToken = token.value.trim();
        if (!/^\d{1,20}:[A-Za-z0-9_-]{20,100}$/.test(botToken)) {
          show("Проверьте токен, выданный BotFather.", "error");
          token.focus();
          return;
        }
        token.value = "";
        void configure("connect_telegram", { bot_token: botToken });
      });
      pane.append(form);
      return node;
    }

    function copyField(label, value, options = {}) {
      const attributes = { readonly: "", "aria-label": label, spellcheck: "false" };
      const field = options.multiline ? element("textarea", { ...attributes, rows: "2" }) :
        element("input", { ...attributes, type: options.secret && !credentialsVisible ? "password" : "text",
          autocomplete: "off" });
      field.value = value;
      const copy = button("Скопировать", async () => {
        try {
          await navigator.clipboard.writeText(field.value);
          if (dialog.open) show("Скопировано");
        } catch {
          if (!dialog.open) return;
          if (options.secret) toggleSecret(true);
          field.focus();
          field.select();
          show("Скопируйте выделенное значение вручную.");
        }
      });
      copy.setAttribute("aria-label", `Скопировать ${label.toLowerCase()}`);
      function toggleSecret(visible = !credentialsVisible) {
        credentialsVisible = visible;
        field.type = visible ? "text" : "password";
        toggle.textContent = visible ? "Скрыть" : "Показать";
        toggle.setAttribute("aria-pressed", String(visible));
      }
      const toggle = options.secret ? button(credentialsVisible ? "Скрыть" : "Показать", () => toggleSecret()) : "";
      if (toggle) toggle.setAttribute("aria-pressed", String(credentialsVisible));
      return element("div", { class: "channel-launch-field" },
        element("label", {}, label, field), element("div", { class: "channel-launch-controls" }, copy, toggle));
    }

    function renderGmailSetup() {
      const details = element("details", { class: "quote-launch-example channel-launch-gmail" },
        element("summary", {}, "Настройка Google Apps Script"));
      details.open = credentialsOpen;
      details.addEventListener("toggle", () => { credentialsOpen = details.open; });
      const content = element("div", { class: "channel-launch-gmail-content" });
      if (credentials) {
        content.append(hint("Добавьте значения в свойства скрипта. Ключ доступен до закрытия мастера."),
          copyField("ONDO_ENDPOINT", credentials.endpoint),
          copyField("ONDO_SECRET", credentials.secret, { secret: true }),
          hint("Укажите ярлык в ONDO_GMAIL_LABEL и запустите installOndoGmail по инструкции."));
      } else {
        content.append(hint("Если скрипт уже настроен, используйте его для проверки. Утерянный ключ можно заменить в настройках каналов."));
      }
      content.append(element("div", { class: "channel-launch-controls" },
        guide("Инструкция Gmail ↗", "gmail-setup.html"),
        !credentials ? go("Настройки каналов", openChannels) : ""));
      details.append(content);
      return details;
    }

    function renderTest() {
      if (!pending()) {
        const node = title(test?.code ? "Срок тестового кода истёк" : "Проверьте входящую заявку");
        pane.append(hint(telegram
          ? "Мастер выдаст код. Добавьте его к сообщению боту, чтобы Ondo показал результат здесь."
          : "Мастер выдаст код для темы письма. После приёма Ondo покажет правило и получателя здесь."));
        actionRow.append(operation(button("Получить код для теста", () => void prepare(), "primary")),
          go("Правила обработки", openRules));
        return node;
      }

      const node = title(telegram ? "Отправьте сообщение боту" : "Отправьте тестовое письмо");
      const username = /^@?([A-Za-z0-9_]+)$/.exec(connection.username)?.[1];
      if (telegram) {
        pane.append(hint("В личном чате бота вставьте пример одним сообщением. Оставьте код в первой строке. Текст под кодом можно заменить, чтобы проверить нужное правило."),
          copyField("Сообщение для бота", `${test.code}\nНужна предварительная смета на установку.`, { multiline: true }));
        if (username) actionRow.append(guide(`Открыть @${username} ↗`, `https://t.me/${username}`));
      } else {
        pane.append(hint("Из другого почтового ящика отправьте письмо на подключённый Gmail. Оставьте код в начале темы и добавьте в письмо текст, подходящий под нужное правило."),
          copyField("Тема письма", `${test.code} Запрос на смету`),
          hint("В подключённом Gmail примените к письму ярлык из настройки ONDO_GMAIL_LABEL. Запустите syncOndoGmail вручную или дождитесь проверки по расписанию."));
        actionRow.append(guide("Открыть Gmail ↗", "https://mail.google.com/"));
      }
      const expiry = formatted(test.expires_at);
      pane.append(element("p", { class: "channel-launch-wait", role: "status" }, expiry
        ? `Ждём пробную заявку. Код действует до ${expiry}.`
        : "Ждём пробную заявку."));
      actionRow.append(operation(button("Проверить сейчас", () => void checkTest(false))));
      return node;
    }

    function renderResult() {
      const node = title("Пробная заявка получена");
      const delivered = formatted(test.delivered_at);
      const opened = formatted(test.read_at);
      const recipient = test.recipient_name || (test.assignee_id ? "Участник пространства" : "Не назначен");
      const delivery = delivered ? `Доставлено в Ondo · ${delivered}` : test.assignee_id ? "Не доставлено" : "Для доставки назначьте участника в правиле";
      const facts = [
        ["Правило", test.rule_name || "Ни одно правило не подошло"],
        ["Получатель", recipient],
        ["Уведомление", delivery],
        opened && ["Открыто", opened],
        test.status && ["Статус заявки", leadStatuses[test.status] || test.status],
        test.due_at && ["Срок", formatted(test.due_at)],
        test.next_step && ["Следующий шаг", test.next_step]
      ].filter(Boolean);
      pane.append(hint("Пробная заявка сохранена отдельно от рабочей очереди."),
        element("dl", { class: "quote-launch-facts" }, ...facts.map(([label, value]) =>
          element("div", {}, element("dt", {}, label), element("dd", {}, value)))));
      actionRow.append(test.lead_id ? go("Открыть заявку", openLead, test.lead_id) : "",
        go("Правила обработки", openRules),
        operation(button("Проверить ещё раз", () => void prepare(), "primary")));
      return node;
    }

    async function rpc(name, args) {
      const response = client.rpc(name, { p_workspace_id: workspace.id, ...args });
      const { data, error } = await (typeof response.abortSignal === "function" ? response.abortSignal(controller.signal) : response);
      if (error) throw error;
      return data;
    }

    function call(action, params) {
      return channelApi.call({ client, workspace, signal: controller.signal }, action, params);
    }

    function poll() {
      clearTimeout(timer);
      if (dialog.open && !busy && connection?.enabled && test?.code && !test.completed_at) {
        timer = setTimeout(() => {
          if (pending()) void checkTest(true);
          else render();
        }, 3000);
      }
    }

    async function perform(task, { quiet = false, focus = false, message = "" } = {}) {
      if (busy || !dialog.open) return;
      clearTimeout(timer);
      setBusy(true, quiet);
      if (!quiet) show(message);
      let redraw = false;
      try {
        redraw = await task();
      } catch (error) {
        if (dialog.open && !controller.signal.aborted) {
          const code = error?.message;
          const errors = channelApi?.errors || {};
          show(code === "channel_not_enabled" ? "Канал больше не принимает заявки. Обновите состояние подключения."
            : Object.hasOwn(errors, code) ? errors[code]
              : quiet ? "Проверка временно недоступна. Повторим автоматически."
                : "Не удалось выполнить действие. Попробуйте снова.", "error");
          if (!loaded) redraw = true;
        }
      } finally {
        if (dialog.open) {
          setBusy(false, quiet);
          if (redraw) render(focus);
          poll();
        }
      }
    }

    async function load() {
      await perform(async () => {
        const [response, tests] = await Promise.all([call("status"), rpc("get_channel_launch_tests")]);
        connection = response.channels[channel] ?? null;
        test = tests?.[channel];
        loaded = true;
        show();
        return true;
      }, { focus: true, message: "Проверяем состояние канала…" });
    }

    async function configure(action, params) {
      await perform(async () => {
        let result;
        try {
          result = await call(action, params);
        } catch (error) {
          if (error?.message !== "email_already_connected") throw error;
          const response = await call("status");
          connection = response.channels[channel] ?? null;
          show("Gmail уже подключён. Продолжите проверку с существующим ключом.");
          return true;
        }
        if (!dialog.open) return false;
        connection = result.channels[channel] ?? null;
        if (action === "setup_email") {
          if (typeof result.secret !== "string" || typeof result.endpoint !== "string") throw new Error("invalid_setup");
          credentials = { secret: result.secret, endpoint: result.endpoint };
          credentialsOpen = true;
        }
        show(telegram ? "Telegram готов принять пробную заявку." : "Подключение Gmail сохранено. Проверьте настройки скрипта.");
        return true;
      }, { focus: true, message: "Сохраняем подключение…" });
    }

    async function prepare() {
      await perform(async () => {
        let result;
        try {
          result = await rpc("prepare_channel_launch_test", { p_channel: channel });
        } catch (error) {
          if (error?.message !== "channel_not_enabled") throw error;
          const response = await call("status");
          connection = response.channels[channel] ?? null;
          show("Канал больше не принимает заявки. Проверьте состояние подключения.", "error");
          return true;
        }
        if (!result?.code) throw new Error("invalid_test");
        test = result;
        show();
        return true;
      }, { focus: true, message: "Создаём код для проверки…" });
    }

    async function checkTest(quiet) {
      await perform(async () => {
        const previous = test;
        const wasPending = pending();
        const results = await rpc("get_channel_launch_tests");
        test = results?.[channel];
        const received = test?.completed_at && previous?.completed_at !== test.completed_at;
        if (received) show("Результат пробной заявки готов.");
        else if (!quiet) show(pending() ? "Пробная заявка пока не получена." : "");
        else if (notice.dataset.kind === "error") show();
        return Boolean(received || previous?.code !== test?.code || wasPending !== pending());
      }, { quiet, focus: !quiet, message: "Проверяем, получена ли заявка…" });
    }

    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      controller.abort();
      clearTimeout(timer);
      credentials = undefined;
      for (const input of dialog.querySelectorAll("input")) input.value = "";
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });
    document.body.append(dialog);
    dialog.showModal();
    void load();
    render();
  }

  window.OndoChannelLaunch = { open, close };
})();
