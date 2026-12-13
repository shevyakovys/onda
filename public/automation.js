(function () {
  "use strict";

  const statuses = { new: "Новая", work: "В работе" };
  const example = {
    name: "Запрос расчёта",
    source: "Сайт",
    keyword: "стоимость",
    assign_owner: "Менеджер продаж",
    assign_status: "work",
    due_hours: 2,
    next_step: "Уточнить детали и отправить расчёт"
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

  function field(label, control, wide = false) {
    return element("label", wide ? { class: "wide" } : {}, label, control);
  }

  function input(name, attributes) {
    return element("input", { name, ...attributes });
  }

  function select(name, placeholder, options) {
    return element("select", { name }, new Option(placeholder, ""),
      ...options.map(([value, label]) => new Option(label, value)));
  }

  function ruleFacts(rule, topicNames, recipients) {
    const conditions = [
      rule.source && `Канал «${rule.source}»`,
      rule.intake_topic_id && `Тема формы «${topicNames.get(rule.intake_topic_id) || "недоступна"}»`,
      rule.keyword && `В описании есть «${rule.keyword}»`,
      rule.answer_question ? `В вопросе «${rule.answer_question}» выбран ответ «${rule.answer_keyword}»`
        : rule.answer_keyword && `В одном из ответов есть «${rule.answer_keyword}»`
    ].filter(Boolean);
    const recipient = recipients.get(rule.assignee_id) || rule.assign_owner;
    const actions = [
      rule.assignee_id ? `Уведомить в Ondo: ${recipient || "участник пространства"}` : rule.assign_owner && `Ответственный: ${rule.assign_owner}`,
      rule.assign_status && `Статус: ${statuses[rule.assign_status]}`,
      rule.due_hours && `Срок: +${rule.due_hours} ч`,
      rule.next_step && `Следующий шаг: ${rule.next_step}`
    ].filter(Boolean);
    return element("dl", { class: "auto-facts" },
      element("div", {}, element("dt", {}, "Если"), element("dd", {}, conditions.join(" и ") || "Поступила любая новая заявка")),
      element("div", {}, element("dt", {}, "То"), ...actions.map(action => element("dd", {}, action)))
    );
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, notify = () => {}, sources }) {
    if (!client || !workspace?.id || !user?.id) return;
    close();
    const isOwner = workspace.owner_id === user.id;
    const topics = workspace.intake_topics || [];
    const topicNames = new Map(topics.map(topic => [topic.id, topic.label]));
    const recipients = new Map();
    let recipientsReady = false;
    const roster = Promise.resolve().then(async () => {
      const { data: members, error } = await client.rpc("list_workspace_members", { p_workspace_id: workspace.id });
      if (error || !Array.isArray(members)) return;
      for (const member of members) {
        if (member.user_id && member.email) recipients.set(member.user_id, member.email);
      }
      recipientsReady = true;
    }).catch(() => {});
    const firstTopic = topicNames.entries().next().value;
    const template = firstTopic ? { ...example, name: firstTopic[1], keyword: null, intake_topic_id: firstTopic[0],
      next_step: "Связаться с клиентом по указанному контакту" } : example;
    let rules = [];
    let editing = null;
    let returnTarget;
    let saving = false;
    let listGeneration = 0;
    let previewVersion = 0;
    let previewAnswerFields = [];
    let draft = null;
    let previewLeads = [];

    const heading = element("h2", { id: "automation-title" }, "Автоматизация");
    const dismissal = element("button", { class: "close", type: "button", "aria-label": "Закрыть", autofocus: "" }, "×");
    const header = element("header", { class: "dialog-head auto-header" },
      element("div", {}, element("p", { class: "overline" }, workspace.name), heading), dismissal);
    const notice = element("p", { class: "auto-notice", role: "status", hidden: "" });
    const list = element("ol", { class: "auto-list", "aria-label": "Правила в порядке выполнения" });
    const add = button("Создать правило", "primary", () => openEditor(null, add));
    const retry = button("Повторить", "subtle", () => void loadRules());
    add.hidden = !isOwner;
    retry.hidden = true;

    const exampleButton = button("Взять за основу", "subtle", () => openEditor(null, exampleButton, template));
    exampleButton.hidden = !isOwner;
    const empty = element("section", { class: "auto-example", hidden: "" },
      element("div", { class: "auto-example-head" },
        element("p", { class: "auto-tag" }, "Пример правила"),
        element("h3", {}, template.name)),
      ruleFacts(template, topicNames, recipients), exampleButton);

    const previewSource = select("source", "Выберите канал", sources.map(item => [item, item]));
    previewSource.required = true;
    previewSource.value = "Сайт";
    const previewTopic = select("topic", "Без темы", [...topicNames]);
    const previewMessage = element("textarea", { name: "message", maxlength: "4000", rows: "2", placeholder: "Например, нужно рассчитать стоимость работ" });
    const previewAnswers = element("fieldset", { class: "auto-group auto-preview-answers", hidden: "" },
      element("legend", {}, "Ответы на вопросы"));
    const previewAnswerHint = element("p", { class: "auto-caption", hidden: "" }, "Выберите тему формы, чтобы проверить правило по ответам.");
    const previewButton = element("button", { class: "button subtle", type: "submit" }, "Проверить правила");
    const previewResult = element("div", { class: "auto-preview-result", role: "status", hidden: "" });
    const previewLead = select("lead", "Заполнить вручную", []);
    const previewLeadField = field("Взять за основу недавнюю заявку", previewLead);
    previewLeadField.hidden = true;
    const previewCaption = element("p", { class: "auto-caption" }, "Выберите пример. Ondo проверит правила без создания заявки.");
    const previewForm = element("form", { class: "stack" },
      previewCaption, previewLeadField,
      element("div", { class: "fields" }, field("Канал", previewSource), field("Тема формы", previewTopic),
        field("Текст обращения", previewMessage, true)), previewAnswerHint, previewAnswers, previewButton, previewResult);
    const preview = element("details", { class: "auto-preview" },
      element("summary", {}, "Предпросмотр обработки"), previewForm);
    const draftHeading = element("h3", { id: "automation-draft-title", tabindex: "-1" }, "Проверка черновика");
    const draftBack = button("Вернуться к редактированию", "subtle", closeDraftPreview);
    const draftPane = element("section", { class: "auto-draft-preview", "aria-labelledby": draftHeading.id, hidden: "" },
      draftHeading, draftBack);

    const overview = element("section", { class: "auto-overview", "aria-label": "Правила обработки" },
      element("p", { class: "auto-copy" }, "При поступлении заявки Ondo проверяет канал, тему формы, описание и ответы на вопросы. Срабатывает первое подходящее правило."),
      preview,
      element("div", { class: "auto-toolbar" },
        element("p", { class: "auto-caption" }, isOwner ? "Порядок выполнения по возрастанию приоритета." : "Правила настраивает владелец пространства."), add),
      notice, retry, list, empty);

    const name = input("name", { maxlength: "100", required: "", placeholder: "Например, Запрос расчёта" });
    const priority = input("priority", { type: "number", min: "1", max: "1000", step: "1", required: "" });
    const source = select("source", "Любой канал", sources.map(item => [item, item]));
    const topic = select("intake_topic_id", "Любая тема", [...topicNames]);
    const keyword = input("keyword", { maxlength: "120", placeholder: "Например, стоимость" });
    const answerKeyword = input("answer_keyword", { maxlength: "120", placeholder: "Например, сегодня", "aria-describedby": "automation-answer-hint" });
    const answerKeywordField = field("Фраза в ответах на вопросы", answerKeyword, true);
    const answerQuestion = select("answer_question", "Искать фразу во всех ответах", []);
    const answerQuestionField = field("Вопрос с вариантами ответа", answerQuestion, true);
    const answerChoice = select("answer_choice", "Выберите вариант", []);
    const answerChoiceField = field("Какой ответ должен быть выбран", answerChoice, true);
    const answerHint = element("p", { class: "auto-caption", id: "automation-answer-hint" }, "Достаточно, чтобы фраза встретилась в одном из ответов формы сайта.");
    const assignee = select("assignee_id", "Нет получателя", []);
    assignee.setAttribute("aria-describedby", "automation-assignee-hint");
    const assigneeHint = element("p", { class: "auto-caption", id: "automation-assignee-hint" });
    const owner = input("assign_owner", { maxlength: "120", placeholder: "Имя сотрудника или название роли" });
    const ownerField = field("Подпись ответственного", owner, true);
    const status = select("assign_status", "Оставить исходный", Object.entries(statuses));
    const due = input("due_hours", { type: "number", min: "1", max: "720", step: "1", placeholder: "Например, 2" });
    const next = input("next_step", { maxlength: "300", placeholder: "Например, подготовить расчёт" });
    const editorHeading = element("h3", { id: "automation-editor-title", tabindex: "-1" });
    const validation = element("p", { class: "error", role: "alert", tabindex: "-1", hidden: "" });
    const save = element("button", { class: "button primary", type: "submit" }, "Сохранить правило");
    const cancel = button("Назад к списку", "subtle", () => showOverview());
    const testDraft = button("Проверить черновик", "subtle", openDraftPreview);
    const form = element("form", { class: "stack auto-editor", "aria-labelledby": editorHeading.id, hidden: "" },
      editorHeading,
      element("div", { class: "fields" }, field("Название правила", name), field("Приоритет (1–1000)", priority)),
      element("fieldset", { class: "auto-group" }, element("legend", {}, "Если"),
        element("p", { class: "auto-caption" }, "Все указанные условия должны совпасть. Пустые условия подходят любым заявкам."),
        element("div", { class: "fields" }, field("Канал", source), field("Тема формы", topic), field("Фраза в описании заявки", keyword, true),
          answerQuestionField, answerChoiceField, answerKeywordField), answerHint),
      element("fieldset", { class: "auto-group" }, element("legend", {}, "То"),
        element("p", { class: "auto-caption" }, "Укажите хотя бы одно действие. Ответственный, заданный вручную при создании заявки, сохраняется."),
        element("div", { class: "fields" },
          field("Получатель уведомления в Ondo", assignee, true),
          element("div", { class: "wide" }, assigneeHint), ownerField, field("Начальный статус", status),
          field("Срок с момента поступления, часов", due), field("Следующий шаг", next, true))),
      validation, element("div", { class: "auto-buttons" }, cancel, testDraft, save));

    const dialog = element("dialog", { class: "dialog drawer auto-dialog", "aria-labelledby": heading.id }, header, overview, form, draftPane);
    activeDialog = dialog;
    dismissal.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      ++listGeneration;
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    function setNotice(text, error = false) {
      notice.textContent = text;
      notice.hidden = !text;
      notice.classList.toggle("error", error);
    }

    function setValidation(text) {
      validation.textContent = text;
      validation.hidden = !text;
    }

    function syncTopic(channel, control) {
      control.disabled = Boolean(channel && channel !== "Сайт") || control.options.length < 2;
      if (control.disabled) control.value = "";
    }

    function syncEditorSource() {
      syncTopic(source.value, topic);
      if (source.value && source.value !== "Сайт") answerKeyword.value = "";
      updateChoiceQuestions();
    }

    function updateChoiceQuestions(previousQuestion = "", previousChoice = "") {
      const selectedTopic = topics.find(item => item.id === topic.value);
      const configured = (selectedTopic?.questions || []).filter(question => question.options?.length);
      answerQuestion.replaceChildren(new Option("Искать фразу во всех ответах", ""),
        ...configured.map(item => new Option(item.label, item.label)));
      if (previousQuestion && !configured.some(item => item.label === previousQuestion)) {
        answerQuestion.add(new Option(`${previousQuestion} · прежний вопрос`, previousQuestion));
      }
      answerQuestion.value = previousQuestion;
      answerQuestion.disabled = answerQuestion.options.length < 2;
      answerQuestionField.hidden = answerQuestion.disabled;
      updateChoiceOptions(previousChoice);
    }

    function updateChoiceOptions(previousChoice = "") {
      const selectedTopic = topics.find(item => item.id === topic.value);
      const options = selectedTopic?.questions.find(question => question.label === answerQuestion.value)?.options || [];
      const exact = Boolean(answerQuestion.value);
      answerChoice.replaceChildren(new Option("Выберите вариант", ""), ...options.map(value => new Option(value, value)));
      if (previousChoice && !options.includes(previousChoice)) answerChoice.add(new Option(`${previousChoice} · прежний вариант`, previousChoice));
      answerChoice.value = previousChoice;
      answerChoice.disabled = !exact;
      answerChoice.required = exact;
      answerChoiceField.hidden = !exact;
      answerKeywordField.hidden = exact;
      answerKeyword.disabled = exact || Boolean(source.value && source.value !== "Сайт");
      answerHint.textContent = exact ? "Сработает только выбранный вариант в этом вопросе." : answerKeyword.disabled
        ? "Это условие доступно для формы сайта."
        : "Достаточно, чтобы фраза встретилась в одном из ответов формы сайта.";
    }

    function syncAssignee() {
      owner.disabled = Boolean(assignee.value);
      ownerField.hidden = owner.disabled;
      assigneeHint.textContent = recipientsReady
        ? "Выбранный участник получит заявку в разделе «Уведомления»."
        : "Список участников недоступен. Откройте редактор снова, чтобы выбрать получателя.";
    }

    function renderPreviewAnswers() {
      invalidatePreview();
      const onSite = previewSource.value === "Сайт";
      const selectedTopic = onSite ? topics.find(topic => topic.id === previewTopic.value) : undefined;
      const questions = selectedTopic?.questions || [];
      previewAnswerFields = questions.map(question => question.options?.length
        ? select("preview_answer", "Выберите ответ", question.options.map(value => [value, value]))
        : element("textarea", { maxlength: "600", rows: "2" }));
      previewAnswers.replaceChildren(element("legend", {}, "Ответы на вопросы"),
        element("p", { class: "auto-caption" }, "Заполните ответы, которые хотите проверить."),
        ...questions.map((question, index) => field(question.label, previewAnswerFields[index])));
      previewAnswers.hidden = previewAnswerFields.length === 0;
      previewAnswerHint.hidden = !onSite || topics.length === 0 || !previewAnswers.hidden;
      previewAnswerHint.textContent = selectedTopic
        ? "У этой темы нет дополнительных вопросов."
        : "Выберите тему формы, чтобы проверить правило по ответам.";
    }

    function invalidatePreview() {
      ++previewVersion;
      previewButton.disabled = false;
      previewResult.hidden = true;
    }

    function applySample({ source: channel, intake_topic_id: topicId, request, intake_answers: answers = [] }) {
      previewSource.value = channel || "Сайт";
      previewTopic.value = topicNames.has(topicId) ? topicId : "";
      syncTopic(previewSource.value, previewTopic);
      renderPreviewAnswers();
      previewMessage.value = request || "";
      const byLabel = new Map(answers.map(answer => [answer.label, answer.value]));
      const questions = topics.find(item => item.id === previewTopic.value)?.questions || [];
      questions.forEach((question, index) => {
        previewAnswerFields[index].value = byLabel.get(question.label) ?? "";
      });
    }

    async function loadPreviewLeads() {
      try {
        const { data, error } = await client.from("leads")
          .select("id,name,source,intake_topic_id,request,intake_answers")
          .eq("workspace_id", workspace.id).eq("is_test", false).order("created_at", { ascending: false }).range(0, 11);
        if (error || !dialog.open || !Array.isArray(data)) return;
        previewLeads = data;
        const selected = previewLead.value;
        previewLead.replaceChildren(new Option("Заполнить вручную", ""),
          ...data.map(lead => new Option(`${lead.name} · ${lead.source} · ${lead.request.slice(0, 56)}`, lead.id)));
        previewLead.value = data.some(lead => lead.id === selected) ? selected : "";
        previewLeadField.hidden = !data.length;
      } catch {
        // The example can still be filled in manually.
      }
    }

    preview.addEventListener("toggle", () => { if (preview.open) void loadPreviewLeads(); });
    previewLead.addEventListener("change", () => {
      const selected = previewLeads.find(lead => lead.id === previewLead.value);
      if (selected) applySample(selected);
      else invalidatePreview();
    });

    syncTopic(previewSource.value, previewTopic);
    renderPreviewAnswers();
    previewSource.addEventListener("change", () => {
      previewTopic.value = "";
      syncTopic(previewSource.value, previewTopic);
      renderPreviewAnswers();
    });
    previewTopic.addEventListener("change", renderPreviewAnswers);
    source.addEventListener("change", () => {
      const previousTopic = topic.value;
      const previousQuestion = answerQuestion.value;
      const previousChoice = answerChoice.value;
      syncEditorSource();
      if (topic.value && topic.value === previousTopic) updateChoiceQuestions(previousQuestion, previousChoice);
    });
    topic.addEventListener("change", () => updateChoiceQuestions());
    answerQuestion.addEventListener("change", () => updateChoiceOptions());
    assignee.addEventListener("change", () => {
      if (!assignee.value && editing?.assignee_id) owner.value = "";
      syncAssignee();
    });
    previewForm.addEventListener("input", event => {
      if (event.target !== previewLead) invalidatePreview();
    });
    previewForm.addEventListener("submit", async event => {
      event.preventDefault();
      if (previewButton.disabled) return;
      const version = previewVersion;
      const sampleDraft = draft;
      previewButton.disabled = true;
      previewResult.hidden = true;
      const request = previewMessage.value.trim();
      const answers = previewAnswerFields.map(answer => answer.value.trim());
      try {
        const { data: result, error } = await client.rpc("compare_workflow_rules", {
          p_workspace_id: workspace.id, p_source: previewSource.value, p_request: request,
          p_topic_id: previewTopic.value || null, p_answers: answers,
          p_draft: sampleDraft, p_rule_id: sampleDraft ? editing?.id ?? null : null
        });
        if (!dialog.open || version !== previewVersion) return;
        if (error || !Array.isArray(result?.current) || (sampleDraft && !Array.isArray(result.proposed))) {
          throw error ?? new Error("Preview unavailable");
        }
        if (sampleDraft) {
          const change = routeSignature(result.current[0]) === routeSignature(result.proposed[0])
            ? "Маршрут для этой заявки сохранится." : "Маршрут для этой заявки изменится.";
          previewResult.replaceChildren(element("p", { class: "auto-preview-change" }, change),
            element("div", { class: "auto-preview-compare" }, renderRoute("Сейчас", result.current, result.current_has_more),
              renderRoute("После сохранения", result.proposed, result.proposed_has_more)));
        } else {
          previewResult.replaceChildren(renderRoute("Сохранённые правила", result.current, result.current_has_more));
        }
        previewResult.hidden = false;
      } catch {
        if (!dialog.open || version !== previewVersion) return;
        previewResult.textContent = "Предпросмотр не загрузился. Повторите проверку.";
        previewResult.hidden = false;
      } finally {
        if (version === previewVersion) previewButton.disabled = false;
      }
    });

    function routeSignature(rule) {
      if (!rule) return null;
      return JSON.stringify([rule.id, rule.name, rule.assignee_id, recipients.get(rule.assignee_id) || rule.assign_owner,
        rule.assign_status, rule.due_hours, rule.next_step]);
    }

    function renderRoute(label, matches, hasMore) {
      const route = element("section", { class: "auto-preview-route" }, element("h4", {}, label));
      const [winner, ...others] = matches;
      if (!winner) {
        route.append(element("p", { class: "auto-caption" }, "Подходящего правила нет. Заявка поступит со статусом «Новая»."));
        return route;
      }
      const ruleLabel = rule => rule.is_draft ? `${rule.name} · черновик` : rule.name;
      const question = topics.find(item => item.id === previewTopic.value)?.questions?.[winner.matched_answer_index]?.label;
      route.append(element("strong", {}, ruleLabel(winner)),
        element("p", { class: "auto-caption" }, `Первое совпадение · приоритет ${winner.priority}`),
        ruleFacts(winner, topicNames, recipients));
      if (winner.matched_answer) {
        route.append(element("div", { class: "auto-preview-match" },
          element("strong", {}, question || "Совпавший ответ"), element("p", {}, winner.matched_answer)));
      }
      if (others.length) {
        route.append(element("p", { class: "auto-preview-others" }, "Другие совпадения · не применятся"),
        element("ol", { class: "auto-preview-rank", start: "2" }, ...others.map(rule =>
          element("li", {}, element("span", {}, ruleLabel(rule)), element("small", {}, `Приоритет ${rule.priority}`)))));
        if (hasMore) route.append(element("p", { class: "auto-caption" }, "Показаны первые 10 совпадений."));
      }
      return route;
    }

    function openDraftPreview() {
      if (!isOwner || saving || !form.reportValidity()) return;
      const fields = readEditor();
      if (!fields) return;
      draft = fields;
      previewLead.value = "";
      const includesAnswers = Boolean(fields.answer_keyword);
      const sampleTopicId = fields.intake_topic_id || (includesAnswers ? topics.find(item => item.questions?.length)?.id : null);
      const questionLabel = fields.answer_question || topics.find(item => item.id === sampleTopicId)?.questions?.[0]?.label;
      applySample({ source: fields.source, intake_topic_id: sampleTopicId, request: fields.keyword,
        intake_answers: questionLabel && includesAnswers ? [{ label: questionLabel, value: fields.answer_keyword }] : [] });
      previewCaption.textContent = editing?.enabled === false
        ? "При сохранении правило останется на паузе. Пример заявки можно изменить."
        : "Измените пример, чтобы сравнить маршрут до и после сохранения правила.";
      previewButton.textContent = "Сравнить маршруты";
      draftPane.insertBefore(previewForm, draftBack);
      form.hidden = true;
      draftPane.hidden = false;
      dialog.scrollTop = 0;
      draftHeading.focus();
      void loadPreviewLeads();
    }

    function closeDraftPreview() {
      draft = null;
      invalidatePreview();
      previewCaption.textContent = "Выберите пример. Ondo проверит правила без создания заявки.";
      previewButton.textContent = "Проверить правила";
      preview.append(previewForm);
      draftPane.hidden = true;
      form.hidden = false;
      testDraft.focus();
    }

    function openEditor(rule, trigger, preset = {}) {
      editing = rule;
      returnTarget = trigger;
      const values = rule ?? preset;
      form.reset();
      topic.replaceChildren(new Option("Любая тема", ""), ...[...topicNames].map(([id, label]) => new Option(label, id)));
      if (values.intake_topic_id && !topicNames.has(values.intake_topic_id)) {
        topic.add(new Option("Удалённая тема", values.intake_topic_id));
      }
      assignee.replaceChildren(new Option("Нет получателя", ""),
        ...[...recipients].map(([id, email]) => new Option(email, id)));
      if (values.assignee_id && !recipients.has(values.assignee_id)) {
        assignee.add(new Option("Текущий участник", values.assignee_id));
      }
      for (const control of [name, source, keyword, answerKeyword, owner, status, due, next]) {
        control.value = values[control.name] ?? "";
      }
      assignee.value = values.assignee_id || "";
      assignee.disabled = !recipientsReady;
      syncAssignee();
      topic.value = values.intake_topic_id || "";
      syncEditorSource();
      if (topic.value && values.answer_question) updateChoiceQuestions(values.answer_question, values.answer_keyword);
      priority.value = rule?.priority ?? Math.min(1000, (rules.at(-1)?.priority ?? 0) + 10);
      editorHeading.textContent = rule ? "Изменить правило" : "Новое правило";
      setValidation("");
      overview.hidden = true;
      form.hidden = false;
      dialog.scrollTop = 0;
      editorHeading.focus();
    }

    function showOverview() {
      form.hidden = true;
      overview.hidden = false;
      (returnTarget?.isConnected ? returnTarget : add).focus();
    }

    function renderRule(rule) {
      const state = element("span", { class: "auto-state", "data-enabled": String(rule.enabled) }, rule.enabled ? "Включено" : "На паузе");
      const row = element("li", { class: "auto-rule" },
        element("div", { class: "auto-rule-head" },
          element("div", {}, element("h3", {}, rule.name), element("p", { class: "auto-caption" }, `Приоритет ${rule.priority}`)),
          state),
        ruleFacts(rule, topicNames, recipients));
      if (isOwner) {
        const edit = button("Изменить", "subtle", () => openEditor(rule, edit));
        edit.dataset.editRule = rule.id;
        edit.setAttribute("aria-label", `Изменить правило «${rule.name}»`);
        const toggle = button(rule.enabled ? "Приостановить" : "Включить", "subtle", () => void toggleRule(rule, toggle));
        toggle.dataset.toggleRule = rule.id;
        toggle.setAttribute("aria-label", `${toggle.textContent} правило «${rule.name}»`);
        row.append(element("div", { class: "auto-buttons" }, edit, toggle));
      }
      return row;
    }

    async function loadRules(successMessage = "") {
      const generation = ++listGeneration;
      invalidatePreview();
      setNotice("Загружаем правила…");
      retry.hidden = true;
      add.disabled = true;
      exampleButton.disabled = true;
      list.inert = true;
      const result = [];
      const pageSize = 200;
      try {
        for (let start = 0; ; start += pageSize) {
          const { data, error } = await client.from("automation_rules").select("*").eq("workspace_id", workspace.id)
            .order("priority").order("created_at").order("id").range(start, start + pageSize - 1);
          if (generation !== listGeneration || !dialog.open) return;
          if (error) throw error;
          result.push(...data);
          if (data.length < pageSize) break;
        }
        await roster;
        if (generation !== listGeneration || !dialog.open) return;
        rules = result;
        list.replaceChildren(...rules.map(renderRule));
        empty.hidden = rules.length > 0;
        add.disabled = false;
        exampleButton.disabled = false;
        list.inert = false;
        setNotice(successMessage || (rules.length ? "" : "Пока нет правил для новых заявок."));
      } catch {
        if (generation !== listGeneration || !dialog.open) return;
        list.replaceChildren();
        empty.hidden = true;
        retry.hidden = false;
        setNotice("Правила не загрузились. Попробуйте ещё раз.", true);
        retry.focus();
      }
    }

    async function toggleRule(rule, trigger) {
      trigger.disabled = true;
      list.inert = true;
      add.disabled = true;
      try {
        const { data, error } = await client.from("automation_rules").update({ enabled: !rule.enabled })
          .eq("workspace_id", workspace.id).eq("id", rule.id).select("id").single();
        if (error || !data) throw error || new Error("Rule unavailable");
        if (!dialog.open) return;
        const message = rule.enabled ? "Правило приостановлено" : "Правило включено";
        await loadRules(message);
        if (!dialog.open) return;
        list.querySelector(`[data-toggle-rule="${data.id}"]`)?.focus();
        notify(message);
      } catch {
        if (!dialog.open) return;
        setNotice("Не удалось изменить состояние правила.", true);
        list.inert = false;
        add.disabled = false;
        trigger.disabled = false;
        trigger.focus();
      }
    }

    function readEditor() {
      const values = new FormData(form);
      const value = key => String(values.get(key) || "").trim();
      const assigneeId = recipientsReady ? value("assignee_id") || null : editing?.assignee_id || null;
      const fields = {
        name: value("name"),
        priority: Number(value("priority")),
        source: value("source") || null,
        intake_topic_id: value("intake_topic_id") || null,
        keyword: value("keyword") || null,
        answer_question: value("answer_question") || null,
        answer_keyword: value("answer_question") ? value("answer_choice") || null : value("answer_keyword") || null,
        assign_owner: assigneeId
          ? (editing?.assignee_id === assigneeId ? editing.assign_owner : null)
          : value("assign_owner") || null,
        assign_status: value("assign_status") || null,
        due_hours: Number(value("due_hours")) || null,
        next_step: value("next_step") || null
      };
      if (recipientsReady) fields.assignee_id = assigneeId;
      if (!fields.name) {
        setValidation("Введите название правила.");
        name.focus();
        return;
      }
      if (!(assigneeId || fields.assign_owner || fields.assign_status || fields.due_hours || fields.next_step)) {
        setValidation("Добавьте хотя бы одно действие.");
        owner.focus();
        return;
      }
      setValidation("");
      return fields;
    }

    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (!isOwner || saving) return;
      const fields = readEditor();
      if (!fields) return;

      saving = true;
      form.inert = true;
      setValidation("");
      save.textContent = "Сохраняем…";
      try {
        const table = client.from("automation_rules");
        const request = editing
          ? table.update(fields).eq("workspace_id", workspace.id).eq("id", editing.id)
          : table.insert({ ...fields, workspace_id: workspace.id, enabled: true });
        const { error, data } = await request.select("id").single();
        if (error || !data) throw error || new Error("Rule unavailable");
        if (!dialog.open) return;
        const message = editing ? "Правило сохранено" : "Правило создано и включено";
        showOverview();
        await loadRules(message);
        if (!dialog.open) return;
        list.querySelector(`[data-edit-rule="${data.id}"]`)?.focus();
        notify(message);
      } catch {
        if (!dialog.open) return;
        form.inert = false;
        setValidation("Правило не сохранилось. Проверьте поля и попробуйте снова.");
        validation.focus();
      } finally {
        saving = false;
        form.inert = false;
        save.textContent = "Сохранить правило";
      }
    });

    document.body.append(dialog);
    dialog.showModal();
    void loadRules();
  }

  window.OndoAutomation = { open, close };
})();
