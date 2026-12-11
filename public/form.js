"use strict";

(() => {
  const token = new URLSearchParams(location.search).get("f");
  const validToken = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const loading = document.getElementById("loading");
  const unavailable = document.getElementById("unavailable");
  const reason = document.getElementById("unavailable-reason");
  const retry = document.getElementById("retry");
  const intro = document.getElementById("intro");
  const recipient = document.getElementById("recipient");
  const workspaceName = document.getElementById("workspace-name");
  const form = document.getElementById("intake");
  const feedback = document.getElementById("feedback");
  const send = document.getElementById("send");
  const success = document.getElementById("success");
  const fields = ["name", "contact", "request"].map(id => document.getElementById(id));
  const website = document.getElementById("website");
  const linkMessage = "Запросите актуальную ссылку у получателя заявки.";

  let client;
  let sending = false;
  let lastAttempt;

  function showUnavailable(message, { canRetry = false, focus = false } = {}) {
    loading.hidden = true;
    form.hidden = true;
    intro.hidden = true;
    recipient.hidden = true;
    reason.textContent = message;
    retry.hidden = !canRetry;
    unavailable.hidden = false;
    if (focus) unavailable.querySelector("h2").focus();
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

  async function loadForm({ focus = false } = {}) {
    if (!token || !validToken.test(token)) {
      showUnavailable(linkMessage, { focus });
      return;
    }

    unavailable.hidden = true;
    loading.hidden = false;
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
      form.hidden = false;
      if (focus) fields[0].focus();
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
    send.textContent = value ? "Отправляем…" : "Отправить заявку";
    form.setAttribute("aria-busy", String(value));
    for (const field of fields) field.readOnly = value;
  }

  for (const field of fields) {
    field.addEventListener("input", () => {
      field.removeAttribute("aria-invalid");
      field.setCustomValidity("");
      feedback.textContent = "";
    });
  }

  retry.addEventListener("click", () => void loadForm({ focus: true }));
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (sending) return;

    const values = fields.map(field => field.value.trim());
    const blankIndex = values.findIndex(value => !value);
    if (blankIndex !== -1) {
      const field = fields[blankIndex];
      field.setAttribute("aria-invalid", "true");
      field.setCustomValidity("Заполните это поле.");
      field.reportValidity();
      return;
    }

    const payload = JSON.stringify(values);
    if (lastAttempt?.payload !== payload) {
      lastAttempt = { payload, id: globalThis.crypto?.randomUUID?.() ?? null };
    }

    feedback.textContent = "";
    setSending(true);
    let response;
    try {
      const [name, contact, request] = values;
      response = await callRpc("submit_public_lead", {
        p_token: token,
        p_name: name,
        p_contact: contact,
        p_request: request,
        p_website: website.value,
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
      success.hidden = false;
      success.querySelector("h2").focus();
      return;
    }
    if (error?.code === "P0002") {
      showUnavailable(linkMessage, { focus: true });
      return;
    }
    if (error?.code === "P0001" && error.message === "submission_rate_limit") {
      feedback.textContent = "Форма временно принимает слишком много заявок. Подождите немного и повторите отправку.";
    } else if (error?.code === "22023") {
      feedback.textContent = "Проверьте, что имя, контакт и описание заполнены, и отправьте заявку ещё раз.";
    } else {
      feedback.textContent = "Не удалось подтвердить отправку. Проверьте соединение и попробуйте ещё раз.";
    }
    send.focus();
  });

  void loadForm();
})();
