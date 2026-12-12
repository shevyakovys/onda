(function () {
  "use strict";

  const maxTopics = 8;
  const statuses = { new: "Новая", work: "В работе" };
  const catalog = {
    services: {
      label: "Услуги",
      description: "Соберите данные для расчёта или выезда, пока клиент заполняет форму.",
      topics: [
        { key: "quote", label: "Запросить смету", questions: [
          { label: "Что нужно рассчитать?", required: true },
          { label: "Какой объём работ?", required: true },
          { label: "Когда планируете начать?", required: false }
        ], confirmation: "Спасибо! Мы получили детали запроса и свяжемся с вами по поводу расчёта." },
        { key: "visit", label: "Вызвать специалиста", questions: [
          { label: "Какую работу нужно выполнить?", required: true },
          { label: "В каком районе нужен выезд?", required: true },
          { label: "Когда вам удобно принять специалиста?", required: false }
        ], confirmation: "Мы получили заявку на выезд и уточним детали по указанному контакту." }
      ],
      rules: [
        { topic: "quote", name: "Запрос расчёта", assign_owner: "Отдел расчётов", assign_status: "work", due_hours: 4, next_step: "Подготовить предварительную смету" },
        { topic: "visit", name: "Выезд специалиста", assign_owner: "Координатор выездов", assign_status: "new", due_hours: 2, next_step: "Согласовать дату и адрес выезда" }
      ]
    },
    sales: {
      label: "Продажи",
      description: "Передавайте розничные вопросы и оптовые заявки по разным маршрутам.",
      topics: [
        { key: "consultation", label: "Консультация по покупке", questions: [
          { label: "Что хотите купить?", required: true },
          { label: "Что важно при выборе?", required: false }
        ], confirmation: "Спасибо! Менеджер ознакомится с вопросом и свяжется с вами." },
        { key: "wholesale", label: "Оптовый заказ", questions: [
          { label: "Какие товары нужны?", required: true },
          { label: "Какое количество потребуется?", required: true },
          { label: "К какому сроку нужен заказ?", required: false }
        ], confirmation: "Мы получили запрос на оптовую поставку. Свяжемся с вами после проверки наличия." }
      ],
      rules: [
        { topic: "consultation", name: "Консультация перед покупкой", assign_owner: "Менеджер продаж", assign_status: "work", due_hours: 2, next_step: "Подобрать варианты и связаться с клиентом" },
        { topic: "wholesale", name: "Запрос на оптовую поставку", assign_owner: "Оптовый отдел", assign_status: "work", due_hours: 4, next_step: "Проверить наличие и подготовить предложение" }
      ]
    },
    support: {
      label: "Поддержка",
      description: "Уточняйте, что случилось, и выделяйте обращения, где помощь нужна сегодня.",
      topics: [
        { key: "issue", label: "Техническая проблема", questions: [
          { label: "Что перестало работать?", required: true },
          { label: "Как скоро нужна помощь?", required: true, options: ["Сегодня", "В ближайшие дни", "На следующей неделе"] },
          { label: "На каком устройстве возникла проблема?", required: false }
        ], confirmation: "Мы получили описание проблемы. Ответ придёт по указанному контакту." },
        { key: "order", label: "Вопрос по заказу", questions: [
          { label: "Какой у вас вопрос?", required: true },
          { label: "Какой номер заказа?", required: false }
        ], confirmation: "Мы получили вопрос по заказу и свяжемся с вами после проверки." }
      ],
      rules: [
        { topic: "issue", name: "Помощь нужна сегодня", answer_question: "Как скоро нужна помощь?", answer_keyword: "Сегодня", assign_owner: "Дежурный поддержки", assign_status: "work", due_hours: 1, next_step: "Связаться с клиентом и начать диагностику" },
        { topic: "issue", name: "Техническая диагностика", assign_owner: "Техническая поддержка", assign_status: "work", due_hours: 4, next_step: "Воспроизвести проблему и проверить детали" },
        { topic: "order", name: "Вопрос о заказе", assign_owner: "Клиентский сервис", assign_status: "new", due_hours: 3, next_step: "Найти заказ и подготовить ответ" }
      ]
    }
  };
  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, variant, handler) {
    const node = element("button", { class: `button ${variant}`, type: "button" }, label);
    node.addEventListener("click", handler);
    return node;
  }

  function selectedButton(label, className, handler) {
    const node = element("button", { class: className, type: "button", "aria-pressed": "false" }, label);
    node.addEventListener("click", handler);
    return node;
  }

  function makePayload({ topics, rules }) {
    const ids = new Map(topics.map(topic => [topic.key, crypto.randomUUID()]));
    return {
      p_topics: topics.map(({ key, ...topic }) => ({ id: ids.get(key), ...topic })),
      p_rules: rules.map(({ topic, ...rule }) => ({ topic_id: ids.get(topic), answer_keyword: null, ...rule }))
    };
  }

  function renderRoute(rule, hasSpecialRoute) {
    const match = rule.answer_question ? `В вопросе «${rule.answer_question}» выбран ответ «${rule.answer_keyword}»`
      : rule.answer_keyword ? `В ответах есть «${rule.answer_keyword}»`
      : hasSpecialRoute ? "Другие заявки по этой теме" : "Все заявки по этой теме";
    const details = [
      ["Ответственный", rule.assign_owner],
      ["Срок от отправки", `${rule.due_hours} ч`],
      ["Статус", statuses[rule.assign_status]],
      ["Следующий шаг", rule.next_step]
    ];
    return element("li", { class: "workflow-route" },
      element("p", { class: "workflow-condition" }, match),
      element("h4", {}, rule.name),
      element("dl", {}, ...details.map(([label, value]) => element("div", {},
        element("dt", {}, label), element("dd", {}, value)))));
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, notify = () => {}, refresh, template, openIntake, openRules }) {
    if (!client || !workspace?.id || !user?.id) return;
    close();

    const canInstall = workspace.owner_id === user.id;
    const validTemplate = typeof template === "string" && Object.hasOwn(catalog, template);
    let active = validTemplate ? template : "services";
    let topicIndex = 0;
    let busy = "";
    let stale = false;
    let revision = workspace.intake_revision ?? 0;
    let topics = workspace.intake_topics ?? [];

    const title = element("h2", { id: "workflow-library-title" }, "Готовые сценарии");
    const dismiss = button("Закрыть", "subtle", close);
    dismiss.setAttribute("autofocus", "");
    const header = element("header", { class: "workflow-library-header" },
      element("div", {}, element("p", { class: "overline" }, workspace.name), title,
        element("p", { class: "workflow-library-hint" }, "Выберите сценарий. Он добавит в форму вопросы для клиента и правила для команды.")), dismiss);

    const description = element("p", { class: "workflow-library-hint" });
    const picker = element("div", { class: "workflow-template-picker", role: "group", "aria-label": "Тип сценария" });
    const topicPicker = element("div", { class: "workflow-topic-picker", role: "group", "aria-label": "Темы в шаблоне" });
    const preview = element("div", { class: "workflow-preview", "aria-label": "Предпросмотр темы" });
    const noticeText = element("p", { class: "workflow-notice", role: "status", hidden: "" });
    const requirement = element("p", { class: "workflow-library-hint", "aria-live": "polite" });
    const installButton = button("Добавить сценарий", "primary", () => void install());
    installButton.hidden = !canInstall;
    installButton.setAttribute("aria-describedby", "workflow-library-availability");
    requirement.id = "workflow-library-availability";

    const updateButton = button("Загрузить актуальные темы", "subtle", () => void reload());
    updateButton.hidden = true;
    const navigation = element("div", { class: "workflow-library-actions", hidden: "" });
    for (const [label, action] of [["Редактировать форму", openIntake], ["Проверить правила", openRules]]) {
      if (typeof action === "function") navigation.append(button(label, "subtle", () => {
        close();
        action();
      }));
    }
    const body = element("section", { class: "workflow-library-body", "aria-label": "Состав сценария" }, description, topicPicker, preview);
    const footer = element("footer", { class: "workflow-library-footer" },
      element("div", {}, requirement, noticeText),
      element("div", { class: "workflow-library-actions" }, updateButton, installButton), navigation);
    const dialog = element("dialog", { class: "dialog workflow-library", "aria-labelledby": title.id }, header, picker, body, footer);
    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });
    dialog.addEventListener("cancel", event => {
      if (busy) event.preventDefault();
    });

    const templateButtons = new Map(Object.entries(catalog).map(([key, choice]) => [key,
      selectedButton(choice.label, "workflow-template-option", () => {
        if (key === active) return;
        active = key;
        topicIndex = 0;
        notice();
        render();
      })]));
    picker.append(...templateButtons.values());

    function notice(message = "", kind = "info") {
      noticeText.textContent = message;
      noticeText.hidden = !message;
      noticeText.dataset.kind = kind;
    }

    function installationProblem() {
      if (!canInstall) return "Добавлять сценарии может владелец рабочего пространства.";
      if (stale) return "Сначала загрузите актуальные темы пространства.";
      const { topics: presetTopics } = catalog[active];
      const names = new Set(topics.map(topic => topic.label.trim().toLocaleLowerCase("ru")));
      const existing = presetTopics.filter(topic => names.has(topic.label.toLocaleLowerCase("ru")));
      if (existing.length) return `В форме уже есть ${existing.map(topic => `«${topic.label}»`).join(" и ")}. Выберите другой сценарий или измените названия тем в форме.`;
      if (topics.length + presetTopics.length > maxTopics) return "В форме может быть до восьми тем. Освободите место для двух тем сценария.";
      return "";
    }

    function updateActions() {
      const problem = installationProblem();
      dismiss.disabled = Boolean(busy);
      installButton.disabled = Boolean(busy || problem);
      installButton.textContent = busy === "install" ? "Добавляем сценарий…" : "Добавить сценарий";
      updateButton.hidden = !stale;
      updateButton.disabled = Boolean(busy);
      const effect = workspace.form_enabled === false
        ? "Форма на паузе. Новые темы появятся в ней после возобновления приёма."
        : "По прежней ссылке сразу откроется форма с добавленными темами.";
      requirement.textContent = problem || `Две темы и правила добавятся к текущему сценарию. ${effect}`;
      for (const control of templateButtons.values()) control.disabled = Boolean(busy);
    }

    function render() {
      const selected = catalog[active];
      description.textContent = selected.description;
      for (const [key, control] of templateButtons) control.setAttribute("aria-pressed", String(key === active));
      const topicButtons = selected.topics.map((topic, index) => {
        const control = selectedButton(topic.label, "workflow-topic-option", () => {
          topicIndex = index;
          for (const [otherIndex, option] of topicButtons.entries()) option.setAttribute("aria-pressed", String(index === otherIndex));
          renderTopic();
        });
        control.setAttribute("aria-pressed", String(index === topicIndex));
        return control;
      });
      topicPicker.replaceChildren(...topicButtons);
      renderTopic();
      updateActions();
    }

    function renderTopic() {
      const preset = catalog[active];
      const topic = preset.topics[topicIndex];
      const routes = preset.rules.filter(rule => rule.topic === topic.key);
      const hasSpecialRoute = routes.some(rule => rule.answer_keyword);
      preview.replaceChildren(
        element("section", { class: "workflow-preview-panel", "aria-labelledby": "workflow-form-preview" },
          element("h3", { id: "workflow-form-preview" }, "В форме клиента"),
          element("ul", { class: "workflow-questions" }, ...topic.questions.map(({ label, required, options }) =>
            element("li", {}, element("strong", {}, label), element("small", {}, options?.join(" · ") || (required ? "Обязательный" : "Необязательный"))))),
          element("div", { class: "workflow-confirmation" }, element("h4", {}, "После отправки"), element("p", {}, topic.confirmation))),
        element("section", { class: "workflow-preview-panel workflow-routing", "aria-labelledby": "workflow-routing-preview" },
          element("h3", { id: "workflow-routing-preview" }, "Куда пойдёт заявка"),
          element("p", { class: "workflow-library-hint" }, "Срабатывает первое подходящее правило в порядке приоритета пространства."),
          element("ol", { class: "workflow-route-list" }, ...routes.map(rule => renderRoute(rule, hasSpecialRoute)))));
    }

    async function reload() {
      if (!stale || busy) return;
      busy = "reload";
      updateActions();
      let moveFocus;
      try {
        const { data, error } = await client.from("workspaces").select("intake_topics,intake_revision").eq("id", workspace.id).single();
        if (error || !data) throw error || new Error("Workspace unavailable");
        if (!dialog.open) return;
        revision = data.intake_revision;
        topics = data.intake_topics;
        stale = false;
        notice("Список тем обновлён. Можно продолжить установку.");
        syncWorkspace(data);
        moveFocus = templateButtons.get(active);
      } catch {
        if (!dialog.open) return;
        notice("Темы не загрузились. Проверьте соединение и повторите попытку.", "error");
      } finally {
        busy = "";
        if (dialog.open) {
          updateActions();
          moveFocus?.focus();
        }
      }
    }

    async function install() {
      if (busy || installationProblem()) return;
      busy = "install";
      notice();
      updateActions();
      let moveFocus;
      try {
        const { data, error } = await client.rpc("install_intake_workflow", {
          p_workspace_id: workspace.id,
          p_revision: revision,
          ...makePayload(catalog[active])
        });
        if (error || !data) throw error || new Error("Workflow installation unavailable");
        if (!dialog.open) return;
        revision = data.intake_revision;
        topics = data.intake_topics;
        syncWorkspace(data);
        notice(`Сценарий «${catalog[active].label}» добавлен. Темы доступны в сценарии приёма, а маршруты — в правилах.`);
        navigation.hidden = navigation.childElementCount === 0;
        notify("Готовый сценарий добавлен");
        moveFocus = navigation.firstElementChild || templateButtons.get(active);
      } catch (error) {
        if (!dialog.open) return;
        stale = error?.code === "40001";
        if (stale) notice("Темы изменились. Загрузите текущую версию перед установкой.", "error");
        else if (error?.code === "22023") notice("Проверьте названия тем и свободное место в форме.", "error");
        else notice("Сценарий не добавился. Проверьте соединение и повторите попытку.", "error");
      } finally {
        busy = "";
        if (dialog.open) {
          updateActions();
          if (stale) updateButton.focus();
          else moveFocus?.focus();
        }
      }
    }

    function syncWorkspace(data) {
      Promise.resolve().then(() => refresh?.(workspace.id, { intake_topics: data.intake_topics, intake_revision: data.intake_revision })).catch(() => {});
    }

    render();
    document.body.append(dialog);
    dialog.showModal();
  }

  window.OndoWorkflowLibrary = { open, close };
})();
