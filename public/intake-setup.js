(function () {
  "use strict";

  const maxTopics = 8;
  const maxQuestions = 6;
  const standardConfirmation = "Команда получила ваше обращение и сможет ответить по указанному контакту.";
  const example = [
    { label: "Нужен расчёт", questions: [
      { label: "Что нужно рассчитать?", required: true },
      { label: "К какому сроку нужен результат?", required: true }
    ], confirmation: "Спасибо! Мы получили детали запроса и свяжемся с вами по поводу расчёта." },
    { label: "Нужна помощь", questions: [
      { label: "Что случилось?", required: true },
      { label: "Номер заказа, если есть", required: false }
    ], confirmation: "Спасибо! Мы получили обращение и вернёмся с ответом по указанному контакту." },
    { label: "Другой вопрос", questions: [], confirmation: null }
  ];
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

  function field(label, control) {
    return element("label", { class: "guided-field" }, element("span", {}, label), control);
  }

  function hint(value) {
    return element("p", { class: "guided-hint" }, value);
  }

  function copyTopics(topics) {
    return topics.map(topic => ({ ...topic, questions: topic.questions.map(question => ({ ...question })) }));
  }

  function cleanTopics(topics) {
    return topics.map(topic => ({
      id: topic.id,
      label: topic.label.trim(),
      questions: topic.questions.map(question => {
        const options = (question.options || []).map(value => value.trim()).filter(Boolean);
        return { label: question.label.trim(), required: question.required, ...(options.length && { options }) };
      }),
      confirmation: topic.confirmation?.trim() || null
    }));
  }

  function findProblem(topics) {
    const names = new Set();
    for (const topic of topics) {
      const name = topic.label.toLocaleLowerCase("ru");
      if (!name || names.has(name)) {
        return { topic, message: name ? "У каждой темы должно быть своё название." : "Введите название темы." };
      }
      names.add(name);
      const questions = new Set();
      for (const [index, question] of topic.questions.entries()) {
        const label = question.label.toLocaleLowerCase("ru");
        if (!label || questions.has(label)) {
          return { topic, index, message: label ? "В одной теме каждый вопрос должен быть уникальным." : "Введите текст вопроса." };
        }
        questions.add(label);
        if (question.options) {
          const choices = question.options.map(value => value.toLocaleLowerCase("ru"));
          if (choices.length < 2 || choices.length > 8 || new Set(choices).size !== choices.length || choices.some(value => value.length > 120)) {
            return { topic, index, message: "Укажите от 2 до 8 разных вариантов по 120 символов или оставьте поле пустым для свободного ответа." };
          }
        }
      }
    }
    return null;
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, refresh, notify = () => {}, openRules }) {
    if (!client || !workspace?.id || !user?.id) return;
    close();

    const canEdit = workspace.owner_id === user.id;
    let revision = workspace.intake_revision ?? 0;
    let saved = cleanTopics(workspace.intake_topics ?? []);
    let draft = copyTopics(saved);
    let selected = draft[0]?.id;
    let busy = false;
    let conflict = false;

    const title = element("h2", { id: "guided-title" }, "Сценарий приёма");
    const dismiss = button("Закрыть", "subtle", close);
    const intro = element("div", { class: "guided-intro" },
      element("p", { class: "overline" }, workspace.name), title,
      hint("Пусть форма задаст нужные вопросы до отправки заявки. Выбранная тема и ответы сохранятся в карточке."));
    const noticeText = element("p", { class: "guided-notice", role: "status", hidden: "" });
    const reload = button("Загрузить сохранённую версию", "subtle", () => void reloadLatest());
    reload.hidden = true;
    const status = element("span", { class: "guided-status" });
    const tabs = element("div", { class: "guided-topics", role: "group", "aria-label": "Темы обращений" });
    const editor = element("div", { class: "guided-editor" });
    const preview = element("div", { class: "guided-preview-content" });
    const add = button("Добавить тему", "subtle", () => {
      const topic = { id: crypto.randomUUID(), label: "", questions: [], confirmation: null };
      draft.push(topic);
      activate(topic.id, "name");
    });
    const addExample = button("Взять за основу три темы", "subtle", () => {
      draft = copyTopics(example.map(topic => ({ ...topic, id: crypto.randomUUID() })));
      activate(draft[0].id, "name");
    });
    add.hidden = !canEdit;
    addExample.hidden = !canEdit;
    const empty = element("div", { class: "guided-empty" }, element("h4", {}, "Простая форма"),
      hint(canEdit ? "Пока клиент оставляет имя, контакт и описание. Добавьте тему со своими уточняющими вопросами."
        : "Клиент оставляет имя, контакт и описание."), addExample);
    const settings = element("section", { class: "guided-settings", "aria-labelledby": "guided-topics-title" },
      element("div", { class: "guided-section-head" }, element("h3", { id: "guided-topics-title" }, "Темы и вопросы"), add),
      tabs, empty, editor);
    const controls = element("div", { class: "guided-layout" }, settings,
      element("section", { class: "guided-preview", "aria-labelledby": "guided-preview-title" },
        element("h3", { id: "guided-preview-title" }, "Что увидит клиент"), preview));
    const link = element("a", { class: "button subtle", target: "_blank", rel: "noreferrer" }, "Открыть форму ↗");
    const rules = openRules ? button("Правила обработки", "subtle", () => {
      dialog.close();
      openRules();
    }) : null;
    const save = button("Опубликовать сценарий", "primary", () => void publish());
    save.hidden = !canEdit;
    const reset = button("Сбросить черновик", "subtle", () => {
      draft = copyTopics(saved);
      notice();
      activate(draft[0]?.id);
      dismiss.focus();
    });
    const navigation = element("div", { class: "guided-actions" }, link);
    if (rules) navigation.append(rules);
    const footer = element("footer", { class: "guided-footer" },
      canEdit ? hint("После публикации темы доступны по текущей ссылке. В правилах обработки можно выбрать тему как условие.")
        : hint("Обновлять сценарий может владелец пространства. В правилах обработки тема может быть условием."),
      element("div", { class: "guided-footer-actions" }, navigation, element("div", { class: "guided-actions" }, reset, save)));

    const dialog = element("dialog", { class: "dialog guided-dialog", "aria-labelledby": "guided-title" },
      element("header", { class: "guided-header" }, intro, dismiss),
      element("div", { class: "guided-status-row" }, status, noticeText, reload), controls, footer);
    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    function setLink(current) {
      const url = new URL("form.html", location.href);
      link.hidden = !current.form_enabled || !current.form_token || !/^https?:$/.test(url.protocol);
      if (!link.hidden) {
        url.searchParams.set("f", current.form_token);
        link.href = url.href;
      }
    }

    function notice(message = "", kind = "info") {
      noticeText.hidden = !message;
      noticeText.textContent = message;
      noticeText.dataset.kind = kind;
    }

    function updateStatus() {
      const changed = JSON.stringify(cleanTopics(draft)) !== JSON.stringify(saved);
      status.textContent = changed ? "Черновик" : saved.length ? "Сценарий опубликован" : "Простая форма";
      status.dataset.state = changed ? "draft" : saved.length ? "live" : "simple";
      save.textContent = busy ? "Подождите…" : draft.length ? "Опубликовать сценарий" : "Включить простую форму";
      save.disabled = busy || conflict || !changed;
      reset.hidden = !canEdit || conflict || !changed;
      reset.disabled = busy;
      add.disabled = draft.length >= maxTopics;
      reload.hidden = !conflict;
      reload.disabled = busy;
      controls.inert = busy;
      controls.setAttribute("aria-busy", String(busy));
      if (rules) rules.disabled = changed || busy;
    }

    function topicName(topic) {
      return topic.label.trim() || "Новая тема";
    }

    function renderTabs() {
      tabs.replaceChildren(...draft.map(topic => {
        const tab = button(topicName(topic), "subtle", () => activate(topic.id, "tab"));
        tab.dataset.topicId = topic.id;
        tab.setAttribute("aria-pressed", String(topic.id === selected));
        return tab;
      }));
    }

    function renderEditor() {
      const topic = draft.find(item => item.id === selected);
      empty.hidden = Boolean(topic);
      editor.hidden = !topic;
      if (!topic) {
        editor.replaceChildren();
        return;
      }

      const name = element("input", { maxlength: "80", "data-guided-field": "name", placeholder: "Например, Запросить расчёт" });
      name.value = topic.label;
      name.readOnly = !canEdit;
      name.addEventListener("input", () => {
        topic.label = name.value;
        const tab = [...tabs.children].find(item => item.dataset.topicId === topic.id);
        if (tab) tab.textContent = topicName(topic);
        renderPreview();
        updateStatus();
      });

      const questions = element("ol", { class: "guided-questions", "aria-label": "Уточняющие вопросы" },
        ...topic.questions.map((question, index) => {
          const label = element("input", { maxlength: "120", "data-guided-field": `question-${index}`, placeholder: "Например, К какому сроку?" });
          label.value = question.label;
          label.readOnly = !canEdit;
          label.addEventListener("input", () => {
            question.label = label.value;
            renderPreview();
            updateStatus();
          });
          const required = element("input", { type: "checkbox" });
          required.checked = question.required;
          required.disabled = !canEdit;
          required.addEventListener("change", () => {
            question.required = required.checked;
            renderPreview();
            updateStatus();
          });
          const options = element("textarea", { rows: "2", maxlength: "980", placeholder: "Оставьте пустым для свободного ответа" });
          options.value = (question.options || []).join("\n");
          options.readOnly = !canEdit;
          options.addEventListener("input", () => {
            question.options = options.value.split("\n").map(value => value.trim()).filter(Boolean);
            renderPreview();
            updateStatus();
          });
          const remove = button("Удалить вопрос", "subtle", () => {
            topic.questions.splice(index, 1);
            activate(topic.id, index ? `question-${index - 1}` : "add-question");
          });
          remove.hidden = !canEdit;
          return element("li", {}, field(`Вопрос ${index + 1}`, label), field("Варианты ответа, по одному в строке", options),
            element("div", { class: "guided-question-actions" }, element("label", { class: "guided-check" }, required, "Обязательный"), remove));
        }));
      const addQuestion = button("Добавить вопрос", "subtle", () => {
        topic.questions.push({ label: "", required: true });
        activate(topic.id, `question-${topic.questions.length - 1}`);
      });
      addQuestion.dataset.guidedField = "add-question";
      addQuestion.disabled = topic.questions.length >= maxQuestions;
      addQuestion.hidden = !canEdit;

      const confirmation = element("textarea", { maxlength: "280", rows: "2", placeholder: "Стандартное подтверждение Ondo" });
      confirmation.value = topic.confirmation ?? "";
      confirmation.readOnly = !canEdit;
      confirmation.addEventListener("input", () => {
        topic.confirmation = confirmation.value;
        renderPreview();
        updateStatus();
      });
      const removeTopic = button("Удалить тему", "subtle", () => {
        const index = draft.indexOf(topic);
        draft.splice(index, 1);
        activate(draft[Math.max(0, index - 1)]?.id, draft.length ? "tab" : "add");
      });
      removeTopic.hidden = !canEdit;
      editor.replaceChildren(field("Название темы", name),
        element("div", { class: "guided-question-list" }, element("h4", {}, "Уточняющие вопросы"),
          questions, addQuestion, topic.questions.length ? "" : hint("В этой теме клиент увидит только основные поля.")),
        field("Подтверждение после отправки", confirmation), removeTopic);
    }

    function renderPreview() {
      const topic = draft.find(item => item.id === selected);
      const form = element("form", { class: "guided-mini-form" });
      if (topic) {
        const input = element("select", { "aria-label": "Тема в предпросмотре" },
          ...draft.map(item => new Option(topicName(item), item.id)));
        input.value = topic.id;
        input.addEventListener("change", () => activate(input.value, "preview"));
        form.append(field("Тема обращения", input));
      }
      for (const [index, question] of (topic?.questions ?? []).entries()) {
        const attributes = { maxlength: "600", ...(question.required ? { required: "" } : { placeholder: "Необязательно" }) };
        const control = question.options?.length
          ? element("select", attributes, new Option("Выберите ответ", ""), ...question.options.map(value => new Option(value, value)))
          : element("input", attributes);
        form.append(field(question.label.trim() || `Вопрос ${index + 1}`, control));
      }
      form.append(
        field("Ваше имя", element("input", { required: "", maxlength: "120" })),
        field("Телефон, почта или мессенджер", element("input", { required: "", maxlength: "240" })),
        field("Чем вам помочь?", element("textarea", { required: "", maxlength: "4000", rows: "2" }))
      );
      form.append(element("button", { class: "button primary", type: "submit" }, "Проверить отправку"));
      form.addEventListener("submit", event => {
        event.preventDefault();
        const again = button("Вернуться к форме", "subtle", () => {
          renderPreview();
          preview.querySelector("select, input")?.focus();
        });
        const success = element("h4", { tabindex: "-1" }, "Заявка была бы принята");
        preview.replaceChildren(element("div", { class: "guided-preview-success" }, success,
          hint(topic?.confirmation?.trim() || standardConfirmation), again));
        success.focus();
      });
      preview.replaceChildren(hint("Используйте вымышленные ответы, чтобы проверить подтверждение."), form);
    }

    function activate(id, focus) {
      selected = id;
      renderTabs();
      renderEditor();
      renderPreview();
      updateStatus();
      if (focus === "add") add.focus();
      else if (focus === "tab") tabs.querySelector('[aria-pressed="true"]')?.focus();
      else if (focus === "preview") preview.querySelector("select")?.focus();
      else if (focus) editor.querySelector(`[data-guided-field="${focus}"]`)?.focus();
    }

    function syncWorkspace() {
      void Promise.resolve().then(() => refresh?.(workspace.id, { intake_topics: copyTopics(saved), intake_revision: revision })).catch(() => {});
    }

    async function publish() {
      if (!canEdit || busy || save.disabled) return;
      const topics = cleanTopics(draft);
      const problem = findProblem(topics);
      if (problem) {
        notice(problem.message, "error");
        activate(problem.topic.id, problem.index === undefined ? "name" : `question-${problem.index}`);
        return;
      }
      busy = true;
      updateStatus();
      notice("Сохраняем сценарий…");
      try {
        const { data, error } = await client.rpc("update_intake_topics", {
          p_workspace_id: workspace.id, p_topics: topics, p_revision: revision
        });
        if (error) throw error;
        revision = data.intake_revision;
        saved = cleanTopics(data.intake_topics);
        draft = copyTopics(saved);
        const message = draft.length ? "Сценарий опубликован" : "Включена простая форма";
        if (dialog.open) {
          activate(draft.find(topic => topic.id === selected)?.id ?? draft[0]?.id);
          notice(message);
          notify(message);
        }
        syncWorkspace();
      } catch (error) {
        if (!dialog.open) return;
        conflict = error?.code === "40001";
        notice(conflict ? "Сценарий уже изменился. Загрузка сохранённой версии заменит ваш черновик."
          : "Ошибка публикации. Проверьте поля и попробуйте ещё раз.", "error");
      } finally {
        busy = false;
        if (dialog.open) updateStatus();
      }
    }

    async function reloadLatest() {
      if (busy) return;
      busy = true;
      updateStatus();
      try {
        const { data, error } = await client.from("workspaces")
          .select("intake_topics,intake_revision,form_token,form_enabled").eq("id", workspace.id).single();
        if (error) throw error;
        if (!dialog.open) return;
        revision = data.intake_revision;
        saved = cleanTopics(data.intake_topics);
        draft = copyTopics(saved);
        setLink(data);
        conflict = false;
        activate(draft[0]?.id);
        syncWorkspace();
        notice("Сохранённая версия загружена");
        dismiss.focus();
      } catch {
        if (dialog.open) notice("Не удалось загрузить сохранённую версию. Черновик открыт в редакторе.", "error");
      } finally {
        busy = false;
        if (dialog.open) updateStatus();
      }
    }

    setLink(workspace);
    activate(selected);
    document.body.append(dialog);
    dialog.showModal();
  }

  window.OndoIntakeSetup = { open, close };
})();
