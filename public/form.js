"use strict";

(() => {
  const token = new URLSearchParams(location.search).get("f");
  const validToken = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const loading = document.getElementById("loading");
  const unavailable = document.getElementById("unavailable");
  const reason = document.getElementById("unavailable-reason");
  const retry = document.getElementById("retry");
  const intro = document.getElementById("intro");
  const formUpdate = document.getElementById("form-update");
  const recipient = document.getElementById("recipient");
  const workspaceName = document.getElementById("workspace-name");
  const topicStep = document.getElementById("topic-step");
  const topicTitle = document.getElementById("topic-title");
  const topicList = document.getElementById("topic-list");
  const form = document.getElementById("intake");
  const guidedDetails = document.getElementById("guided-details");
  const selectedTopic = document.getElementById("selected-topic");
  const changeTopic = document.getElementById("change-topic");
  const guidedQuestions = document.getElementById("guided-questions");
  const feedback = document.getElementById("feedback");
  const send = document.getElementById("send");
  const success = document.getElementById("success");
  const successMessage = document.getElementById("success-message");
  const fields = ["name", "contact", "request"].map(id => document.getElementById(id));
  const website = document.getElementById("website");
  const linkMessage = "Запросите актуальную ссылку у получателя заявки.";
  const defaultSuccessMessage = successMessage.textContent;

  let client;
  let intake;
  let topic;
  let answers = [];
  let sending = false;
  let lastAttempt;

  function showUnavailable(message, { canRetry = false, focus = false } = {}) {
    loading.hidden = true;
    form.hidden = true;
    topicStep.hidden = true;
    formUpdate.hidden = true;
    intro.hidden = true;
    recipient.hidden = true;
    reason.textContent = message;
    retry.hidden = !canRetry;
    unavailable.hidden = false;
    if (focus) unavailable.querySelector("h2").focus();
  }

  function resetTopic() {
    topic = undefined;
    answers = [];
    guidedQuestions.replaceChildren();
    guidedQuestions.hidden = true;
    guidedDetails.hidden = true;
    feedback.textContent = "";
  }

  function showTopics({ focus = false } = {}) {
    resetTopic();
    form.hidden = true;
    intro.textContent = "Выберите, с каким вопросом обращаетесь.";
    topicStep.hidden = false;
    if (focus) topicTitle.focus();
  }

  function selectTopic(option) {
    resetTopic();
    formUpdate.hidden = true;
    formUpdate.textContent = "";
    topic = option;
    selectedTopic.textContent = topic.label;
    topic.questions.forEach((question, index) => {
      const field = document.createElement("div");
      field.className = "field";
      const choices = question.options;
      const input = document.createElement(choices ? "select" : "input");
      input.id = `guided-answer-${index}`;
      if (choices) {
        for (const [value, text] of [["", "Выберите ответ"], ...choices.map(choice => [choice, choice])]) {
          const option = document.createElement("option");
          option.value = value;
          option.textContent = text;
          input.append(option);
        }
      } else input.maxLength = 600;
      input.required = question.required;
      const label = document.createElement("label");
      label.htmlFor = input.id;
      label.textContent = question.label;
      if (!question.required) {
        const optional = document.createElement("span");
        optional.className = "question-optional";
        optional.textContent = " · необязательно";
        label.append(optional);
      }
      input.addEventListener("input", () => clearValidation(input));
      field.append(label, input);
      guidedQuestions.append(field);
      answers.push(input);
    });
    guidedQuestions.hidden = answers.length === 0;
    guidedDetails.hidden = false;
    intro.textContent = "Добавьте детали и оставьте удобный контакт.";
    topicStep.hidden = true;
    form.hidden = false;
    selectedTopic.focus();
  }

  async function callRpc(name, args) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      return await client.rpc(name, args).abortSignal(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  async function loadForm({ focus = false, updated = false } = {}) {
    if (!token || !validToken.test(token)) {
      showUnavailable(linkMessage, { focus });
      return;
    }

    unavailable.hidden = true;
    loading.hidden = false;
    form.hidden = true;
    topicStep.hidden = true;
    try {
      const { url, key } = window.ONDO_CONFIG || {};
      if (!url || !key || typeof window.supabase?.createClient !== "function") {
        showUnavailable("Не удалось открыть форму. Попробуйте позже.", { focus });
        return;
      }

      client ??= window.supabase.createClient(url, key, {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      });

      const { data, error } = await callRpc("get_public_form", { p_token: token });
      if (error?.code === "P0002") {
        showUnavailable(linkMessage, { focus });
        return;
      }
      if (error) throw error;
      if (!data || typeof data.name !== "string" || !data.name.trim()) {
        showUnavailable(linkMessage, { focus });
        return;
      }

      workspaceName.textContent = data.name;
      recipient.hidden = false;
      loading.hidden = true;
      intro.hidden = false;
      intake = data.intake?.topics?.length ? data.intake : undefined;
      if (updated) {
        formUpdate.textContent = intake
          ? "Список тем или вопросов обновился. Выберите тему ещё раз."
          : "Вопросы формы обновились. Проверьте данные перед отправкой.";
      }
      formUpdate.hidden = !formUpdate.textContent;
      if (intake) {
        const options = intake.topics.map(option => {
          const button = document.createElement("button");
          button.type = "button";
          button.className = "topic-option";
          button.textContent = option.label;
          button.addEventListener("click", () => selectTopic(option));
          return button;
        });
        topicList.replaceChildren(...options);
        showTopics({ focus });
      } else {
        resetTopic();
        intro.textContent = "Опишите, чем вам помочь, и оставьте удобный контакт.";
        form.hidden = false;
        if (focus) fields[0].focus();
      }
    } catch {
      showUnavailable("Не удалось загрузить форму. Проверьте соединение и попробуйте ещё раз.", {
        canRetry: true,
        focus,
      });
    }
  }

  function setSending(value) {
    sending = value;
    send.disabled = value;
    changeTopic.disabled = value;
    send.textContent = value ? "Отправляем…" : "Отправить заявку";
    form.setAttribute("aria-busy", String(value));
    for (const field of [...fields, ...answers]) {
      if (field.tagName === "SELECT") field.disabled = value;
      else field.readOnly = value;
    }
  }

  function clearValidation(field) {
    field.removeAttribute("aria-invalid");
    field.setCustomValidity("");
    feedback.textContent = "";
  }

  for (const field of fields) {
    field.addEventListener("input", () => clearValidation(field));
  }

  changeTopic.addEventListener("click", () => showTopics({ focus: true }));
  retry.addEventListener("click", () => void loadForm({ focus: true }));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (sending || form.hidden) return;

    const blank = [...fields, ...answers].find(field => field.required && !field.value.trim());
    if (blank) {
      blank.setAttribute("aria-invalid", "true");
      blank.setCustomValidity("Заполните это поле.");
      blank.reportValidity();
      return;
    }

    const [name, contact, request] = fields.map(field => field.value.trim());
    const baseArgs = { p_token: token, p_name: name, p_contact: contact, p_request: request, p_website: website.value };
    const args = topic ? {
      ...baseArgs,
      p_revision: intake.revision,
      p_topic_id: topic.id,
      p_answers: answers.map(field => field.value.trim()),
    } : baseArgs;
    const payload = JSON.stringify(args);
    if (lastAttempt?.payload !== payload) {
      lastAttempt = { payload, id: globalThis.crypto?.randomUUID?.() ?? null };
    }

    feedback.textContent = "";
    setSending(true);
    let response;
    try {
      response = await callRpc(topic ? "submit_guided_lead" : "submit_public_lead", {
        ...args,
        p_submission_id: lastAttempt.id,
      });
    } catch {
      response = {};
    } finally {
      setSending(false);
    }

    const { data, error } = response;
    if (!error && data === true) {
      form.reset();
      lastAttempt = undefined;
      form.hidden = true;
      intro.hidden = true;
      formUpdate.hidden = true;
      successMessage.textContent = topic?.confirmation?.trim() || defaultSuccessMessage;
      success.hidden = false;
      success.querySelector("h2").focus();
      return;
    }
    if (error?.code === "P0002") {
      showUnavailable(linkMessage, { focus: true });
      return;
    }
    if (error?.code === "40001" && error.message === "form_changed") {
      lastAttempt = undefined;
      await loadForm({ focus: true, updated: true });
      return;
    }
    if (error?.code === "P0001" && error.message === "submission_rate_limit") {
      feedback.textContent = "Форма временно принимает слишком много заявок. Подождите немного и повторите отправку.";
    } else if (error?.code === "22023") {
      feedback.textContent = "Проверьте обязательные поля и отправьте заявку ещё раз.";
    } else {
      feedback.textContent = "Не удалось подтвердить отправку. Проверьте соединение и попробуйте ещё раз.";
    }
    send.focus();
  });

  void loadForm();
})();
