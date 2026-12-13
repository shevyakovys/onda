(function () {
  "use strict";

  let activeDialog;
  const deadlineWarnings = [
    [0, "Только при просрочке"], [15, "За 15 минут"], [30, "За 30 минут"],
    [60, "За 1 час"], [120, "За 2 часа"], [240, "За 4 часа"]
  ];

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, variant = "secondary") {
    return element("button", { type: "button", class: "ondo-workspace-button", "data-variant": variant }, label);
  }

  function labeledField(label, input) {
    return element("label", { class: "ondo-workspace-field" }, element("span", {}, label), input);
  }

  function hint(text = "") {
    return element("p", { class: "ondo-workspace-hint" }, text);
  }

  function section(title, text, ...content) {
    return element("section", { class: "ondo-workspace-section" }, element("h3", {}, title), hint(text), ...content);
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, refresh, notify = () => {}, section: requested = "settings" }) {
    if (!client || !workspace?.id) return;
    close();
    const isForm = requested === "form";
    let current = workspace;
    let isOwner = Boolean(user?.id && user.id === current.owner_id);
    const heading = element("h2", { id: "ondo-workspace-title" }, isForm ? "Форма для клиентов" : "Настройки пространства");
    const subtitle = hint(current.name);
    const dismiss = button("Закрыть", "quiet");
    dismiss.setAttribute("autofocus", "");
    const notice = element("p", { class: "ondo-workspace-notice", role: "status", hidden: "" });
    const controls = element("fieldset", { class: "ondo-workspace-controls" });
    const dialog = element("dialog", { class: "ondo-workspace", "aria-labelledby": heading.id },
      element("header", { class: "ondo-workspace-header" }, element("div", {}, heading, subtitle), dismiss), notice, controls);
    const view = isForm ? formSection() : settingsSection();

    function showNotice(message = "", kind = "info") {
      notice.textContent = message;
      notice.hidden = !message;
      notice.dataset.kind = kind;
    }

    async function rpc(name, args = {}) {
      const { data, error } = await client.rpc(name, { p_workspace_id: current.id, ...args });
      if (error) throw error;
      return data;
    }

    function updateDetails() {
      subtitle.textContent = current.name;
      view.render();
    }

    async function mutate(operation, success, failure, after) {
      if (!isOwner || controls.disabled) return;
      controls.disabled = true;
      controls.setAttribute("aria-busy", "true");
      showNotice();
      try {
        await operation();
        if (dialog.open) {
          updateDetails();
          showNotice(success);
          notify(success);
        }
        try {
          await refresh?.();
        } catch {
          if (dialog.open) showNotice("Изменения сохранены. Обновите страницу, чтобы увидеть их в списке пространств.");
        }
      } catch (error) {
        if (dialog.open) showNotice(typeof failure === "function" ? failure(error) : failure, "error");
      } finally {
        controls.disabled = false;
        controls.removeAttribute("aria-busy");
        if (dialog.open) after?.();
      }
    }

    async function updateWorkspace(name, enabled) {
      current = await rpc("update_workspace", { p_name: name, p_form_enabled: enabled });
    }

    async function copyField(field, success) {
      try {
        await navigator.clipboard.writeText(field.value);
        if (dialog.open) {
          showNotice(success);
          notify(success);
        }
      } catch {
        if (!dialog.open) return;
        field.focus();
        field.select();
        showNotice("Текст выделен. Скопируйте его сочетанием Ctrl+C или ⌘C.");
      }
    }

    function formSection() {
      const status = element("strong", { class: "ondo-workspace-state", role: "status" });
      const linkInput = element("input", { readonly: "", type: "url", spellcheck: "false" });
      const copyLink = button("Скопировать ссылку", "primary");
      const openForm = element("a", { class: "ondo-workspace-button", target: "_blank", rel: "noopener noreferrer" }, "Открыть форму ↗");
      const linkCaption = hint();
      const share = element("section", { class: "ondo-workspace-share", "aria-label": "Публичная ссылка" },
        status, element("h3", {}, "Одна ссылка для ваших клиентов"), hint("Клиенту достаточно имени, контакта и текста обращения. Отправленная заявка попадёт в очередь с источником «Сайт»."),
        labeledField("Публичная ссылка", linkInput), element("div", { class: "ondo-workspace-actions" }, copyLink, openForm), linkCaption);

      const format = element("select", {}, new Option("Ссылка в виде кнопки", "link"), new Option("Форма прямо на странице", "iframe"));
      const code = element("textarea", { class: "ondo-workspace-code", readonly: "", rows: "4", spellcheck: "false" });
      const copyCode = button("Скопировать HTML");
      const website = section("Разместить на сайте", "Добавьте ссылку на кнопку в конструкторе сайта или вставьте готовый HTML.",
        labeledField("Способ размещения", format), labeledField("HTML для сайта", code), element("div", { class: "ondo-workspace-actions" }, copyCode));

      const toggle = button("", "secondary");
      const rotate = button("Заменить ссылку", "quiet");
      const cancel = button("Отмена", "quiet");
      const confirm = button("Заменить", "danger");
      const rotationPrompt = element("div", { class: "ondo-workspace-confirm", role: "group", "aria-label": "Подтверждение замены ссылки", hidden: "" },
        element("p", {}, "Старая ссылка перестанет принимать заявки. После замены обновите кнопку, встроенную форму и ссылки в профилях."),
        element("div", { class: "ondo-workspace-actions" }, cancel, confirm));
      const accessHint = hint("При паузе текущий адрес сохраняется. Его можно включить снова.");
      const manage = section("Управление приёмом", "Владелец управляет доступностью публичной формы.", accessHint,
        element("div", { class: "ondo-workspace-actions" }, toggle, rotate), rotationPrompt);
      controls.append(share, website, manage);

      function updateCode() {
        const source = linkInput.value;
        const href = source.replaceAll("&", "&amp;").replaceAll('"', "&quot;");
        code.value = !source ? "" : format.value === "iframe"
          ? `<iframe\n  src="${href}"\n  title="Оставить заявку"\n  width="100%" height="760"\n  style="border:0" loading="lazy" referrerpolicy="no-referrer">\n</iframe>`
          : `<a href="${href}" target="_blank" rel="noopener noreferrer">\n  Оставить заявку\n</a>`;
      }

      function render() {
        const link = new URL("form.html", window.location.href);
        const available = Boolean(current.form_token) && /^https?:$/.test(link.protocol);
        if (available) link.searchParams.set("f", current.form_token);
        linkInput.value = available ? link.href : "";
        openForm.href = available ? link.href : "";
        openForm.hidden = !available || !current.form_enabled;
        copyLink.disabled = copyCode.disabled = !available;
        status.textContent = current.form_enabled ? "Принимает заявки" : "Приём приостановлен";
        status.dataset.enabled = String(current.form_enabled);
        linkCaption.textContent = !available ? "Откройте кабинет по адресу опубликованного сайта, чтобы получить ссылку."
          : current.form_enabled ? "Отправьте ссылку в переписке, закрепите её в профиле или разместите на сайте."
            : "После включения форму можно снова открыть по этой ссылке.";
        toggle.textContent = current.form_enabled ? "Приостановить приём" : "Включить приём";
        toggle.disabled = rotate.disabled = !isOwner;
        accessHint.textContent = isOwner ? "При паузе текущий адрес сохраняется. Его можно включить снова." : "Вы можете скопировать публичную ссылку и HTML для сайта.";
        updateCode();
      }

      copyLink.addEventListener("click", () => copyField(linkInput, "Ссылка скопирована"));
      copyCode.addEventListener("click", () => copyField(code, "HTML скопирован"));
      format.addEventListener("change", updateCode);
      toggle.addEventListener("click", () => {
        const enabled = !current.form_enabled;
        void mutate(() => updateWorkspace(null, enabled), enabled ? "Форма принимает заявки" : "Форма приостановлена",
          "Не удалось изменить состояние формы.", () => toggle.focus());
      });
      rotate.addEventListener("click", () => {
        rotationPrompt.hidden = false;
        cancel.focus();
      });
      cancel.addEventListener("click", () => {
        rotationPrompt.hidden = true;
        rotate.focus();
      });
      confirm.addEventListener("click", () => {
        void mutate(async () => {
          current = await rpc("rotate_form_token");
          rotationPrompt.hidden = true;
        }, "Создана новая ссылка", "Не удалось заменить ссылку.", () => (rotationPrompt.hidden ? copyLink : confirm).focus());
      });
      return { render };
    }

    function deadlineSection() {
      const state = element("strong", { class: "ondo-workspace-state" });
      const timing = hint();
      const enabled = element("input", { type: "checkbox", name: "deadline-alert-enabled" });
      const warning = element("select", { name: "deadline-warning-minutes" });
      const save = button("Сохранить напоминания");
      save.type = "submit";
      const form = element("form", { class: "ondo-workspace-deadline" },
        element("label", { class: "ondo-workspace-check" }, enabled, element("span", {}, "Включить напоминания")),
        element("div", { class: "ondo-workspace-line" }, labeledField("Первое напоминание", warning), save));
      const card = section("Напоминания о сроках",
        "Ondo проверяет сроки примерно каждые 5 минут и уведомляет ответственного. Если ответственный не назначен, уведомление получает владелец.",
        state, timing, form,
        hint("Напоминания действуют для сроков с момента включения. Уже просроченные заявки видны в очереди."));
      let savedEnabled;
      let savedWarning;

      function syncDraft() {
        warning.disabled = !enabled.checked;
        const warningChanged = enabled.checked && Number(warning.value) !== savedWarning;
        save.disabled = enabled.checked === savedEnabled && !warningChanged;
      }

      function render() {
        const nextEnabled = Boolean(current.deadline_alert_started_at);
        const nextWarning = current.deadline_warning_minutes ?? 60;
        if (nextEnabled !== savedEnabled || nextWarning !== savedWarning) {
          savedEnabled = nextEnabled;
          savedWarning = nextWarning;
          const options = deadlineWarnings.map(([minutes, label]) => new Option(label, String(minutes)));
          if (!deadlineWarnings.some(([minutes]) => minutes === savedWarning)) {
            options.push(new Option(`За ${savedWarning} мин`, String(savedWarning)));
          }
          warning.replaceChildren(...options);
          enabled.checked = savedEnabled;
          warning.value = String(savedWarning);
        }
        state.textContent = savedEnabled ? "Включены" : "Выключены";
        state.dataset.enabled = String(savedEnabled);
        const interval = deadlineWarnings.find(([minutes]) => minutes === savedWarning)?.[1] || `За ${savedWarning} мин`;
        timing.textContent = !savedEnabled ? "" : savedWarning ? `${interval} до срока и при просрочке.` : "Только при просрочке.";
        form.hidden = !isOwner;
        syncDraft();
      }

      enabled.addEventListener("change", syncDraft);
      warning.addEventListener("change", syncDraft);
      form.addEventListener("submit", event => {
        event.preventDefault();
        if (save.disabled) return;
        const nextEnabled = enabled.checked;
        const nextWarning = nextEnabled ? Number(warning.value) : savedWarning;
        void mutate(async () => {
          const settings = await rpc("set_workspace_deadline_alerts", {
            p_enabled: nextEnabled, p_warning_minutes: nextWarning
          });
          if (!Number.isInteger(settings?.deadline_warning_minutes) || !Object.hasOwn(settings, "deadline_alert_started_at")) {
            throw new Error("Invalid deadline settings");
          }
          current = {
            ...current, deadline_warning_minutes: settings.deadline_warning_minutes,
            deadline_alert_started_at: settings.deadline_alert_started_at
          };
        }, "Настройки напоминаний сохранены", "Не удалось сохранить напоминания. Попробуйте ещё раз.",
        () => enabled.focus());
      });
      return { card, render };
    }

    function settingsSection() {
      let memberRequest = 0;
      const deadline = deadlineSection();
      const access = element("strong", { class: "ondo-workspace-state" });
      const nameInput = element("input", { required: "", maxlength: "100", autocomplete: "organization" });
      const saveName = button("Сохранить");
      saveName.type = "submit";
      const nameForm = element("form", { class: "ondo-workspace-line" }, labeledField("Название компании или команды", nameInput), saveName);
      const teamStatus = element("p", { class: "ondo-workspace-hint", role: "status" });
      const memberList = element("ul", { class: "ondo-workspace-members", "aria-label": "Участники" });
      const retryMembers = button("Повторить", "quiet");
      retryMembers.hidden = true;
      const emailInput = element("input", { type: "email", required: "", maxlength: "254", autocomplete: "off", placeholder: "name@company.ru" });
      const addMember = button("Добавить коллегу", "primary");
      addMember.type = "submit";
      const inviteForm = element("form", { class: "ondo-workspace-line" }, labeledField("Email участника", emailInput), addMember);
      const inviteHint = hint("Коллега сначала регистрируется в Ondo и подтверждает адрес. После добавления он увидит пространство при следующей загрузке кабинета.");
      const roles = element("details", { class: "ondo-workspace-roles" }, element("summary", {}, "Права участников"),
        hint("Владелец управляет пространством, доступом коллег, формой и правилами."),
        hint("Участники видят общую очередь, могут обрабатывать заявки и просматривать правила."));
      controls.append(
        section("Профиль пространства", "Название видно команде в кабинете и клиентам в публичной форме.", access, nameForm),
        section("Команда и доступ", "Управляйте тем, кто может работать с заявками в этом пространстве.",
          teamStatus, memberList, retryMembers, inviteForm, inviteHint, roles),
        deadline.card
      );

      function render() {
        access.textContent = isOwner ? "Вы — владелец" : "Вы — участник";
        access.dataset.enabled = String(isOwner);
        nameInput.value = current.name;
        nameInput.readOnly = !isOwner;
        saveName.hidden = !isOwner;
        inviteForm.hidden = inviteHint.hidden = !isOwner;
        deadline.render();
      }

      async function loadMembers() {
        const request = ++memberRequest;
        teamStatus.textContent = "Загружаем участников…";
        retryMembers.hidden = true;
        try {
          const members = await rpc("list_workspace_members") || [];
          if (!dialog.open || request !== memberRequest) return;
          memberList.replaceChildren(...members.map(memberRow));
          teamStatus.textContent = members.length ? `В команде · ${members.length}` : "Участников пока нет.";
        } catch {
          if (!dialog.open || request !== memberRequest) return;
          teamStatus.textContent = "Не удалось загрузить список участников.";
          retryMembers.hidden = false;
        }
      }

      function memberRow(member) {
        const owner = member.role === "owner";
        const email = member.email || "Участник";
        const role = element("span", { class: "ondo-workspace-role" }, owner ? "Владелец" : "Участник");
        const row = element("li", {}, element("span", { class: "ondo-workspace-member-id" }, email), role);
        if (!isOwner || owner) return row;
        const remove = button("Убрать доступ", "quiet");
        remove.setAttribute("aria-label", `Убрать доступ для ${email}`);
        const cancel = button("Отмена", "quiet");
        const confirm = button("Убрать доступ", "danger");
        const prompt = element("div", { class: "ondo-workspace-confirm", role: "group", "aria-label": "Подтверждение удаления участника", hidden: "" },
          element("p", {}, `${email} больше не сможет открывать это пространство.`),
          element("div", { class: "ondo-workspace-actions" }, cancel, confirm));
        row.append(remove, prompt);
        remove.addEventListener("click", () => {
          prompt.hidden = false;
          cancel.focus();
        });
        cancel.addEventListener("click", () => {
          prompt.hidden = true;
          remove.focus();
        });
        confirm.addEventListener("click", () => {
          void mutate(async () => {
            await rpc("remove_workspace_member", { p_user_id: member.user_id });
            await loadMembers();
          }, "Участник больше не имеет доступа", "Не удалось убрать доступ.", () => (row.isConnected ? confirm : emailInput).focus());
        });
        return row;
      }

      nameInput.addEventListener("input", () => nameInput.setCustomValidity(""));
      nameForm.addEventListener("submit", event => {
        event.preventDefault();
        const name = nameInput.value.trim();
        if (!name) {
          nameInput.setCustomValidity("Введите название пространства.");
          nameInput.reportValidity();
          return;
        }
        if (name !== current.name) void mutate(() => updateWorkspace(name, null), "Название сохранено", "Не удалось сохранить название.", () => saveName.focus());
      });
      retryMembers.addEventListener("click", loadMembers);
      inviteForm.addEventListener("submit", event => {
        event.preventDefault();
        const email = emailInput.value.trim();
        void mutate(async () => {
          await rpc("add_workspace_member", { p_email: email });
          emailInput.value = "";
          await loadMembers();
        }, "Участник добавлен", error => error?.code === "P0002"
          ? "Аккаунт с таким подтверждённым email не найден. Проверьте адрес и регистрацию участника."
          : "Не удалось добавить участника.", () => emailInput.focus());
      });
      return { render, loadMembers };
    }

    dismiss.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      dialog.remove();
      if (activeDialog === dialog) activeDialog = null;
    }, { once: true });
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
      await view.loadMembers?.();
    })();
  }

  window.OndoWorkspace = Object.freeze({ open, close });
})();
