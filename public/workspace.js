(function () {
  "use strict";

  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) {
      node.setAttribute(name, value);
    }
    node.append(...children);
    return node;
  }

  function button(label, variant = "secondary") {
    return element("button", { type: "button", class: "ondo-workspace-button", "data-variant": variant }, label);
  }

  function labeledField(label, input) {
    return element("label", { class: "ondo-workspace-field" }, element("span", {}, label), input);
  }

  function section(title, text, ...content) {
    return element("section", { class: "ondo-workspace-section" },
      element("h3", {}, title), element("p", { class: "ondo-workspace-hint" }, text), ...content);
  }

  async function rpc(client, name, args) {
    const { data, error } = await client.rpc(name, args);
    if (error) throw error;
    return data;
  }

  function open({ client, workspace, user, refresh, notify = () => {} }) {
    if (!client || !workspace?.id) return;
    activeDialog?.close();
    let current = workspace;
    let isOwner = Boolean(user?.id && user.id === current.owner_id);

    const heading = element("h2", { id: "ondo-workspace-title" }, "Настройки пространства");
    const subtitle = element("p", { class: "ondo-workspace-hint" }, current.name);
    const close = button("Закрыть", "quiet");
    close.setAttribute("autofocus", "");
    const notice = element("p", { class: "ondo-workspace-notice", role: "status", hidden: "" });
    const controls = element("fieldset", { class: "ondo-workspace-controls" });
    const dialog = element("dialog", { class: "ondo-workspace", "aria-labelledby": heading.id },
      element("header", { class: "ondo-workspace-header" }, element("div", {}, heading, subtitle), close),
      notice,
      controls);

    const nameInput = element("input", { required: "", maxlength: "100", autocomplete: "organization" });
    const saveName = button("Сохранить");
    saveName.type = "submit";
    const nameForm = element("form", { class: "ondo-workspace-line" },
      labeledField("Название компании или команды", nameInput), saveName);

    const formState = element("strong", { class: "ondo-workspace-state" });
    const linkInput = element("input", { readonly: "", type: "url", spellcheck: "false" });
    const copyLink = button("Копировать");
    const visit = element("a", { class: "ondo-workspace-button", "data-variant": "quiet", target: "_blank", rel: "noopener" }, "Открыть форму");
    const toggleForm = button("", "secondary");
    const rotate = button("Заменить ссылку", "quiet");
    const rotateConfirm = button("Заменить", "danger");
    const rotateCancel = button("Отмена", "quiet");
    const rotationPrompt = element("div", { class: "ondo-workspace-confirm", hidden: "" },
      element("p", {}, "По прежней ссылке больше нельзя будет отправить заявку. Новую ссылку нужно разместить заново."),
      element("div", { class: "ondo-workspace-actions" }, rotateCancel, rotateConfirm));

    const memberList = element("ul", { class: "ondo-workspace-members", "aria-label": "Участники" });
    const teamStatus = element("p", { class: "ondo-workspace-hint", role: "status" });
    const retryMembers = button("Повторить", "quiet");
    retryMembers.hidden = true;
    const emailInput = element("input", { type: "email", required: "", maxlength: "254", autocomplete: "off", placeholder: "name@company.ru" });
    const addMember = button("Добавить", "primary");
    addMember.type = "submit";
    const inviteForm = element("form", { class: "ondo-workspace-line" },
      labeledField("Email участника", emailInput), addMember);
    const inviteHint = element("p", { class: "ondo-workspace-hint" }, "Участник сначала должен зарегистрироваться в Ondo и подтвердить email.");

    const ownerHint = element("p", { class: "ondo-workspace-hint", hidden: "" }, "Название, форму и состав команды может менять владелец пространства.");
    controls.append(
      ownerHint,
      section("Пространство", "Это название увидят участники и клиенты в форме заявки.", nameForm),
      section("Форма для клиентов", "Поделитесь ссылкой, чтобы клиенты могли оставить заявку.",
        formState,
        element("div", { class: "ondo-workspace-line" }, labeledField("Ссылка для клиентов", linkInput), copyLink),
        element("div", { class: "ondo-workspace-actions" }, visit, toggleForm, rotate), rotationPrompt),
      section("Команда", "Участники видят заявки этого пространства и могут обрабатывать их.",
        memberList, teamStatus, retryMembers, inviteForm, inviteHint)
    );

    function showNotice(message = "", kind = "info") {
      notice.textContent = message;
      notice.hidden = !message;
      notice.dataset.kind = kind;
    }

    function updateDetails() {
      const link = new URL("form.html", window.location.href);
      if (current.form_token) link.searchParams.set("f", current.form_token);
      subtitle.textContent = current.name;
      nameInput.value = current.name;
      ownerHint.hidden = isOwner;
      nameInput.readOnly = !isOwner;
      saveName.disabled = !isOwner;
      linkInput.value = current.form_token ? link.href : "";
      copyLink.disabled = !current.form_token;
      visit.href = link.href;
      visit.hidden = !current.form_enabled || !current.form_token;
      formState.textContent = current.form_enabled ? "Принимает заявки" : "Приём приостановлен";
      formState.dataset.enabled = String(current.form_enabled);
      toggleForm.textContent = current.form_enabled ? "Приостановить приём" : "Включить приём";
      toggleForm.disabled = !isOwner;
      rotate.disabled = !isOwner;
      inviteForm.hidden = !isOwner;
      inviteHint.hidden = !isOwner;
    }

    async function loadMembers() {
      teamStatus.textContent = "Загружаем участников…";
      retryMembers.hidden = true;
      try {
        const members = await rpc(client, "list_workspace_members", { p_workspace_id: current.id });
        memberList.replaceChildren(...(members || []).map(memberRow));
        teamStatus.textContent = members?.length ? "" : "Участников пока нет.";
      } catch {
        teamStatus.textContent = "Не удалось загрузить список участников.";
        retryMembers.hidden = false;
      }
    }

    function memberRow(member) {
      const owner = member.role === "owner";
      const email = member.email || "Участник";
      const role = element("span", { class: "ondo-workspace-role" }, owner ? "Владелец" : "Участник");
      const row = element("li", {}, element("span", { class: "ondo-workspace-member-id" }, email), role);
      if (isOwner && !owner) {
        const remove = button("Удалить", "quiet");
        remove.setAttribute("aria-label", `Убрать доступ для ${email}`);
        remove.addEventListener("click", () => {
          if (!window.confirm(`Убрать доступ к заявкам у ${email}?`)) return;
          mutate(async () => {
            await rpc(client, "remove_workspace_member", { p_workspace_id: current.id, p_user_id: member.user_id });
            await loadMembers();
          }, "Доступ участника удалён", "Не удалось убрать доступ.", () => emailInput.focus());
        });
        row.append(remove);
      }
      return row;
    }

    async function mutate(operation, success, failure, after) {
      if (!isOwner || controls.disabled) return;
      controls.disabled = true;
      controls.setAttribute("aria-busy", "true");
      showNotice();
      try {
        await operation();
        updateDetails();
        showNotice(success);
        notify(success);
        try {
          await refresh?.();
        } catch {
          showNotice("Изменения сохранены. Обновите страницу, если они ещё не видны в списке пространств.");
        }
      } catch (error) {
        showNotice(typeof failure === "function" ? failure(error) : failure, "error");
      } finally {
        controls.disabled = false;
        controls.removeAttribute("aria-busy");
        if (dialog.open) after?.();
      }
    }

    async function updateWorkspace(name, enabled) {
      const updated = await rpc(client, "update_workspace", {
        p_workspace_id: current.id, p_name: name, p_form_enabled: enabled
      });
      current = updated;
    }

    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (activeDialog === dialog) activeDialog = null;
    }, { once: true });
    nameInput.addEventListener("input", () => nameInput.setCustomValidity(""));
    nameForm.addEventListener("submit", event => {
      event.preventDefault();
      const name = nameInput.value.trim();
      if (!name) {
        nameInput.setCustomValidity("Введите название пространства.");
        nameInput.reportValidity();
        return;
      }
      if (name === current.name) return;
      mutate(() => updateWorkspace(name, null), "Название сохранено", "Не удалось сохранить название.", () => saveName.focus());
    });
    toggleForm.addEventListener("click", () => {
      const enabled = !current.form_enabled;
      mutate(() => updateWorkspace(null, enabled),
        enabled ? "Форма принимает заявки" : "Форма приостановлена",
        "Не удалось изменить состояние формы.", () => toggleForm.focus());
    });
    copyLink.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(linkInput.value);
        showNotice("Ссылка скопирована");
        notify("Ссылка скопирована");
      } catch {
        linkInput.focus();
        linkInput.select();
        showNotice("Ссылка выделена. Скопируйте её через контекстное меню или сочетание Ctrl+C / ⌘C.");
      }
    });
    rotate.addEventListener("click", () => {
      rotationPrompt.hidden = false;
      rotateCancel.focus();
    });
    rotateCancel.addEventListener("click", () => {
      rotationPrompt.hidden = true;
      rotate.focus();
    });
    rotateConfirm.addEventListener("click", () => {
      mutate(async () => {
        current = await rpc(client, "rotate_form_token", { p_workspace_id: current.id });
        rotationPrompt.hidden = true;
      }, "Создана новая ссылка", "Не удалось заменить ссылку.",
      () => (rotationPrompt.hidden ? copyLink : rotateConfirm).focus());
    });
    retryMembers.addEventListener("click", loadMembers);
    inviteForm.addEventListener("submit", event => {
      event.preventDefault();
      const email = emailInput.value.trim();
      mutate(async () => {
        await rpc(client, "add_workspace_member", { p_workspace_id: current.id, p_email: email });
        emailInput.value = "";
        await loadMembers();
      }, "Участник добавлен", error => error?.code === "P0002"
        ? "Аккаунт с таким подтверждённым email не найден. Проверьте адрес и регистрацию участника."
        : "Не удалось добавить участника.", () => emailInput.focus());
    });

    document.body.append(dialog);
    activeDialog = dialog;
    updateDetails();
    dialog.showModal();
    void (async () => {
      if (!user?.id) {
        try {
          const { data } = await client.auth.getSession();
          const userId = data?.session?.user?.id;
          isOwner = Boolean(userId && userId === current.owner_id);
        } catch {
          isOwner = false;
        }
        if (!dialog.open) return;
        updateDetails();
      }
      await loadMembers();
    })();
  }

  window.OndoWorkspace = Object.freeze({ open });
})();
