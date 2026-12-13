(function () {
  "use strict";

  const sample = [
    ["Что нужно рассчитать?", "Монтаж оборудования"],
    ["Какой объём работ?", "Два филиала"]
  ];
  const dateFormat = new Intl.DateTimeFormat("ru-RU", { dateStyle: "short", timeStyle: "short" });
  const errors = {
    launch_recipient_unavailable: "Участник больше недоступен. Обновите список и выберите получателя.",
    launch_test_changed: "Пробная заявка уже изменилась. Загрузите текущий результат.",
    launch_conflicting_rule: "Другое правило срабатывает раньше. Проверьте порядок правил перед публикацией.",
    launch_topic_conflict: "Такая тема уже есть в форме. Проверьте текущий сценарий приёма.",
    invalid_intake_topics: "Проверьте свободное место в форме и названия тем. Форма поддерживает до восьми тем."
  };
  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, variant, click) {
    const node = element("button", { class: `button ${variant}`, type: "button" }, label);
    node.addEventListener("click", click);
    return node;
  }

  function facts(rows) {
    return element("dl", { class: "quote-launch-facts" }, ...rows.map(([label, value]) =>
      element("div", {}, element("dt", {}, label), element("dd", {}, value))));
  }

  function formatted(value) {
    const date = new Date(value || NaN);
    return Number.isNaN(date.getTime()) ? "" : dateFormat.format(date);
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, refresh, notify = () => {}, openNotifications, openLead, openSettings, openRules, openChannel }) {
    if (!client || !workspace?.id || !user?.id) return;
    close();

    const owner = workspace.owner_id === user.id;
    const heading = element("h2", { id: "quote-launch-title" }, "Мастер запуска");
    const dismiss = button("Закрыть", "subtle", close);
    dismiss.setAttribute("autofocus", "");
    const labels = ["Получатель", "Пробная доставка", "Ссылка для клиентов"];
    const steps = labels.map(label => element("li", {}, label));
    const progress = element("ol", { class: "quote-launch-progress", "aria-label": "Этапы запуска" }, ...steps);
    const pane = element("div", { class: "quote-launch-pane" });
    const notice = element("p", { role: "status", class: "quote-launch-notice", hidden: "" });
    const actions = element("div", { class: "quote-launch-actions" });
    const dialog = element("dialog", { class: "dialog quote-launch", "aria-labelledby": heading.id },
      element("header", { class: "quote-launch-header" },
        element("div", {}, element("p", { class: "overline" }, workspace.name), heading), dismiss),
      progress, pane, notice, actions);
    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    let members = [];
    let memberError = false;
    let recipient = user.id;
    let status;
    let stage = typeof openChannel === "function" ? "channels" : "loading";
    let busy = false;
    let formPaused = workspace.form_enabled === false;
    let attempt;
    let publicationError;

    function showNotice(message = "", kind = "info") {
      notice.hidden = !message;
      notice.dataset.kind = kind;
      notice.textContent = message;
    }

    function go(label, action, arg) {
      if (typeof action !== "function") return "";
      return button(label, "subtle", () => {
        close();
        action(arg);
      });
    }

    function render(focus = false) {
      const current = ["choose", "tested", "published"].indexOf(stage);
      steps.forEach((step, index) => {
        step.dataset.complete = String(index < current);
        if (index === current) step.setAttribute("aria-current", "step");
        else step.removeAttribute("aria-current");
      });
      progress.hidden = !owner || current < 0;
      dialog.setAttribute("aria-busy", String(busy));
      pane.replaceChildren();
      actions.replaceChildren();

      let stepTitle;
      if (stage === "guest") {
        stepTitle = renderTitle("Настройка доступна владельцу пространства");
        pane.append(element("p", { class: "quote-launch-hint" }, "Пробные и рабочие заявки, назначенные вам, появятся в уведомлениях Ondo."));
        actions.append(go("Открыть уведомления", openNotifications));
      } else if (stage === "channels") {
        stepTitle = renderChannels();
      } else if (stage === "loading") {
        pane.append(element("p", { class: "quote-launch-hint" }, "Загружаем состояние запуска…"));
      } else if (stage === "failed") {
        stepTitle = renderTitle("Состояние запуска недоступно");
        actions.append(button("Повторить", "primary", () => void load()));
      } else if (stage === "choose") {
        stepTitle = renderRecipient();
      } else if (stage === "tested") {
        stepTitle = renderTest();
      } else if (stage === "published") {
        stepTitle = renderPublished();
      }

      if (owner && stage !== "channels" && typeof openChannel === "function") {
        const back = button("Все каналы", "subtle", () => {
          stage = "channels";
          showNotice();
          render(true);
        });
        back.disabled = busy || stage === "loading";
        actions.append(back);
      }

      if (focus) stepTitle?.focus();
    }

    function renderTitle(label) {
      const title = element("h3", { tabindex: "-1" }, label);
      pane.append(title);
      return title;
    }

    function renderChannels() {
      const title = renderTitle("Откуда будут приходить заявки?");
      const cards = element("div", { class: "quote-launch-channels" });
      for (const [label, description, glyph, channel] of [
        ["Форма на сайте", "Запустите готовый сценарий для заявок на смету.", "↗", "site"],
        ["Telegram", "Подключите бота и проверьте сообщение из личного чата.", "➤", "telegram"],
        ["Gmail", "Подключите ярлык и проверьте письмо из почты.", "✉", "email"]
      ]) {
        const card = element("button", { class: "quote-launch-channel", type: "button" },
          element("span", { "aria-hidden": "true", class: "quote-launch-channel-icon" }, glyph),
          element("span", {}, element("strong", {}, label), element("small", {}, description)),
          element("span", { "aria-hidden": "true" }, "→"));
        card.addEventListener("click", () => {
          if (channel === "site") void load();
          else {
            close();
            openChannel(channel);
          }
        });
        cards.append(card);
      }
      pane.append(cards);
      return title;
    }

    function renderRecipient() {
      const title = renderTitle("Кто получит заявку на смету?");
      pane.append(element("p", { class: "quote-launch-hint" }, "Выберите участника команды. Пример придёт ему в уведомлениях Ondo."));
      const picker = element("select", { name: "recipient", id: "quote-launch-recipient" }, new Option("Выберите участника", ""),
        ...members.map(member => new Option(member.user_id === user.id ? `${member.email} · вы` : member.email, member.user_id)));
      picker.value = members.some(member => member.user_id === recipient) ? recipient : "";
      picker.disabled = busy || !members.length;
      const send = element("button", { class: "button primary", type: "submit" }, busy ? "Отправляем…" : "Отправить пробную заявку");
      send.disabled = busy || !picker.value;
      const form = element("form", { class: "quote-launch-recipient" },
        element("label", { for: picker.id }, "Получатель в Ondo"), picker, send);
      picker.addEventListener("change", () => {
        recipient = picker.value;
        send.disabled = !recipient || busy;
        showNotice();
      });
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (picker.value) void sendTest(picker.value);
      });
      if (memberError) {
        pane.append(element("p", { class: "quote-launch-hint" }, "Список участников не загрузился."));
        actions.append(button("Загрузить участников", "primary", () => void load()));
      } else if (!members.length) {
        pane.append(element("p", { class: "quote-launch-hint" }, "В пространстве пока нет участников с подтверждённой почтой."));
        actions.append(button("Обновить список участников", "primary", () => void load()));
      } else {
        pane.append(form);
      }
      const demo = element("details", { class: "quote-launch-example" },
        element("summary", {}, "Посмотреть пробную заявку"),
        facts([...sample, ["Правило", "Смета — передача заявки"], ["Следующий шаг", "Подготовить предварительную смету"], ["Срок", "4 часа"]]));
      pane.append(demo);
      if (typeof openSettings === "function") actions.append(go("Управление участниками", openSettings));
      return title;
    }

    function renderTest() {
      const title = renderTitle(status.delivered_at ? "Пробная заявка доставлена в Ondo" : "Пробная заявка создана");
      const delivery = status.read_at ? `Открыта ${formatted(status.read_at)}`
        : status.delivered_at ? `Доставлена ${formatted(status.delivered_at)} · пока не открыта` : "Статус доставки загружается";
      pane.append(facts([
        ["Получатель", status.recipient_name || "Участник пространства"],
        ["Уведомление", delivery],
        ["Правило", "Смета — передача заявки"],
        ["Срок", formatted(status.due_at) || "4 часа"],
        ...sample
      ]), element("p", { class: "quote-launch-hint" }, "Пробная заявка доступна из уведомления. После публикации рабочие заявки поступят через постоянную ссылку формы."));
      const available = memberError || members.some(member => member.user_id === status.recipient_id);
      const publish = button(busy ? "Публикуем…" : "Опубликовать форму", "primary", () => void publishForm());
      publish.disabled = busy || !status.delivered_at || !available;
      const check = button("Обновить статус", "subtle", () => void load({ keep: true }));
      check.disabled = busy;
      const change = button("Выбрать другого получателя", "subtle", () => {
        if (busy) return;
        stage = "choose";
        publicationError = undefined;
        showNotice();
        render(true);
      });
      change.disabled = busy;
      actions.append(publish, check, change);
      if (status.test_lead_id) actions.append(go("Открыть пробную заявку", openLead, status.test_lead_id));
      if (status.recipient_id === user.id) actions.append(go("Мои уведомления", openNotifications));
      if (publicationError === "launch_conflicting_rule") actions.append(go("Проверить порядок правил", openRules));
      if (!available) pane.append(element("p", { class: "quote-launch-notice", "data-kind": "error" }, "Этот получатель больше не входит в пространство. Выберите участника команды."));
      return title;
    }

    function renderPublished() {
      const title = renderTitle("Форма для заявок на смету опубликована");
      const token = status.form_token || workspace.form_token;
      if (token) {
        const url = new URL("form.html", location.href);
        url.searchParams.set("f", token);
        const field = element("input", { id: "quote-launch-link", type: "url", readonly: "", value: url.href });
        field.value = url.href;
        const label = element("label", { class: "quote-launch-link", for: field.id }, "Публичная ссылка для клиентов", field);
        pane.append(element("p", { class: "quote-launch-hint" }, "Отправьте ссылку клиентам или разместите её на сайте. Новые заявки появятся в очереди, а получатель увидит уведомление в Ondo."), label);
        actions.append(button("Скопировать ссылку", "primary", () => void copyLink(field)));
        if (formPaused) pane.append(element("p", { class: "quote-launch-notice", "data-kind": "error" }, "Приём формы сейчас на паузе. Возобновите его в разделе «Форма для клиентов»."));
        else actions.append(element("a", { class: "button subtle", href: url.href, target: "_blank", rel: "noopener noreferrer" }, "Открыть форму"));
      }
      actions.append(go("Открыть правила", openRules));
      return title;
    }

    async function copyLink(field) {
      try {
        await navigator.clipboard.writeText(field.value);
        showNotice("Ссылка скопирована.");
      } catch {
        field.focus();
        field.select();
        showNotice("Ссылка выделена. Нажмите Ctrl+C или ⌘C, чтобы скопировать её.");
      }
    }

    function fromStatus(data) {
      status = data;
      if (data?.recipient_id) recipient = data.recipient_id;
      if (typeof data?.form_enabled === "boolean") formPaused = !data.form_enabled;
      stage = data?.published_at ? "published" : data?.test_lead_id ? "tested" : "choose";
    }

    async function load({ keep = false } = {}) {
      if (busy || !owner) return;
      busy = true;
      if (!keep) stage = "loading";
      publicationError = undefined;
      showNotice();
      render();
      try {
        const [launch, people] = await Promise.all([
          client.rpc("get_quote_intake_status", { p_workspace_id: workspace.id }),
          client.rpc("list_workspace_members", { p_workspace_id: workspace.id })
        ]);
        if (launch.error) throw launch.error;
        if (!dialog.open) return;
        memberError = Boolean(people.error);
        members = (Array.isArray(people.data) ? people.data : []).filter(member => member.user_id && member.email);
        fromStatus(launch.data);
        if (keep) showNotice("Состояние доставки обновлено.");
      } catch {
        if (!dialog.open) return;
        if (!keep) stage = "failed";
        showNotice("Не удалось загрузить состояние запуска. Повторите попытку.", "error");
      } finally {
        busy = false;
        if (dialog.open) render(true);
      }
    }

    async function sendTest(selected) {
      if (busy) return;
      if (attempt?.recipient !== selected) attempt = { recipient: selected, id: crypto.randomUUID() };
      busy = true;
      publicationError = undefined;
      showNotice();
      render();
      try {
        const { data, error } = await client.rpc("test_quote_intake", {
          p_workspace_id: workspace.id, p_recipient_id: selected, p_request_id: attempt.id
        });
        if (error || !data?.test_lead_id) throw error || new Error("Quote test unavailable");
        if (!dialog.open) return;
        attempt = undefined;
        fromStatus(data);
        notify("Пробная заявка создана");
      } catch (error) {
        if (!dialog.open) return;
        showNotice(errors[error?.message] || "Не удалось подтвердить отправку. Повторите попытку.", "error");
      } finally {
        busy = false;
        if (dialog.open) render(true);
      }
    }

    async function publishForm() {
      if (busy || !status?.test_lead_id || !status.delivered_at) return;
      busy = true;
      publicationError = undefined;
      showNotice();
      render();
      try {
        const { data, error } = await client.rpc("publish_quote_intake", {
          p_workspace_id: workspace.id, p_test_lead_id: status.test_lead_id
        });
        if (error || !data?.published_at) throw error || new Error("Quote publication unavailable");
        Promise.resolve().then(() => refresh?.(workspace.id)).catch(() => {});
        if (!dialog.open) return;
        formPaused = false;
        fromStatus(data);
        notify("Приём заявок запущен");
      } catch (error) {
        if (!dialog.open) return;
        publicationError = error?.message;
        showNotice(errors[error?.message] || (error?.code === "40001"
          ? "Состояние запуска изменилось. Обновите статус перед публикацией."
          : "Не удалось опубликовать форму. Проверьте соединение и повторите попытку."), "error");
      } finally {
        busy = false;
        if (dialog.open) render(true);
      }
    }

    if (!owner) stage = "guest";
    render();
    document.body.append(dialog);
    dialog.showModal();
    if (owner && stage === "loading") void load();
  }

  window.OndoQuoteLaunch = { open, close };
})();
