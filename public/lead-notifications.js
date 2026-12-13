(function () {
  "use strict";

  const date = new Intl.DateTimeFormat("ru-RU", {
    day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
  });
  const deadlineLabels = new Map([
    ["deadline_soon", "Срок приближается"],
    ["deadline_overdue", "Срок прошёл"]
  ]);
  const pageSize = 25;
  let activeDialog;

  function element(tag, attributes = {}, ...children) {
    const node = document.createElement(tag);
    for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value);
    node.append(...children);
    return node;
  }

  function button(label, className, action) {
    const node = element("button", { class: className, type: "button" }, label);
    node.addEventListener("click", action);
    return node;
  }

  function close() {
    activeDialog?.close();
  }

  function open({ client, workspace, user, openLead, notify = () => {}, refresh = () => {} }) {
    if (!client || !workspace?.id || !user?.id) return;
    close();

    let unreadOnly = false;
    let generation = 0;
    let opening = false;
    let offset = 0;
    const listed = new Set();

    const heading = element("h2", { id: "lead-notifications-title" }, "Уведомления");
    const dismiss = button("×", "close", close);
    dismiss.setAttribute("aria-label", "Закрыть уведомления");
    dismiss.setAttribute("autofocus", "");
    const header = element("header", { class: "dialog-head" },
      element("div", {}, element("p", { class: "overline" }, workspace.name), heading), dismiss);

    const all = button("Все", "button subtle", () => changeFilter(false));
    const unread = button("Непрочитанные", "button subtle", () => changeFilter(true));
    const reload = button("Обновить", "button subtle", () => void loadPage());
    const controls = element("div", { class: "lead-notification-controls" },
      element("div", { class: "lead-notification-filters", role: "group", "aria-label": "Какие уведомления показать" }, all, unread), reload);
    const status = element("p", { class: "lead-notification-state", role: "status", hidden: "" });
    const list = element("ul", { class: "lead-notification-list", "aria-label": "Уведомления о заявках" });
    const more = button("Показать ещё", "button subtle", () => void loadPage(true));
    more.hidden = true;

    const dialog = element("dialog", { class: "dialog drawer lead-notification-dialog", "aria-labelledby": heading.id },
      header, controls, status, list, more);
    activeDialog = dialog;
    dialog.addEventListener("close", () => {
      ++generation;
      if (activeDialog === dialog) activeDialog = undefined;
      dialog.remove();
    });

    function showStatus(message, error = false) {
      status.textContent = message;
      status.hidden = !message;
      status.classList.toggle("error", error);
    }

    function changeFilter(onlyUnread) {
      unreadOnly = onlyUnread;
      all.setAttribute("aria-pressed", String(!unreadOnly));
      unread.setAttribute("aria-pressed", String(unreadOnly));
      void loadPage();
    }

    function rowFor(notification) {
      const deadlineLabel = deadlineLabels.get(notification.notice_kind);
      const title = element("strong", {}, notification.title || (deadlineLabel ? "Заявка" : "Назначена заявка"));
      const created = new Date(notification.created_at);
      const superseded = Boolean(notification.superseded_at);
      const transferred = superseded && !deadlineLabel;
      const obsolete = superseded && Boolean(deadlineLabel);
      const unread = !superseded && !notification.read_at;
      const state = superseded ? (transferred ? "Заявка передана" : "Неактуально") : (unread ? "Новое" : "Прочитано");
      const labels = element("span", { class: "lead-notification-labels" },
        element("span", { class: "lead-notification-pill" }, state));
      if (deadlineLabel) {
        labels.append(element("span", { class: "lead-notification-pill lead-notification-kind", "data-kind": notification.notice_kind }, deadlineLabel));
        const deadline = new Date(notification.deadline_at || NaN);
        if (Number.isFinite(deadline.getTime())) {
          labels.append(element("span", { class: "lead-notification-deadline" }, "Срок",
            element("time", { datetime: deadline.toISOString() }, date.format(deadline))));
        }
      }
      if (notification.is_test) labels.append(element("span", { class: "lead-notification-pill" }, "Пробная заявка"));
      if (!deadlineLabel && Number.isFinite(created.getTime())) {
        labels.append(element("time", { datetime: created.toISOString() }, date.format(created)));
      }

      const action = button("", "lead-notification-row", () => void follow(notification));
      action.dataset.unread = String(unread);
      action.dataset.transferred = String(transferred);
      action.dataset.obsolete = String(obsolete);
      action.append(element("span", { class: "lead-notification-row-body" }, title, labels),
        element("span", { class: "lead-notification-arrow", "aria-hidden": "true" }, "↗"));
      return element("li", {}, action);
    }

    async function loadPage(append = false) {
      const request = ++generation;
      if (!append) {
        offset = 0;
        listed.clear();
        list.replaceChildren();
      }
      const start = offset;
      reload.disabled = true;
      more.disabled = true;
      if (!append) more.hidden = true;
      list.setAttribute("aria-busy", "true");
      showStatus("Загружаем уведомления…");

      try {
        let query = client.from("lead_notifications").select("id,lead_id,title,created_at,read_at,is_test,superseded_at,notice_kind,deadline_at")
          .eq("workspace_id", workspace.id).eq("recipient_id", user.id);
        if (unreadOnly) query = query.is("read_at", null).is("superseded_at", null);
        const { data: rows, error } = await query.order("created_at", { ascending: false })
          .order("id", { ascending: false }).range(start, start + pageSize);
        if (!dialog.open || request !== generation) return;
        if (error) throw error;

        for (const notification of rows.slice(0, pageSize)) {
          if (listed.has(notification.id)) continue;
          listed.add(notification.id);
          list.append(rowFor(notification));
        }
        offset = start + Math.min(rows.length, pageSize);
        more.hidden = rows.length <= pageSize;
        showStatus(listed.size ? "" : unreadOnly ? "Непрочитанных уведомлений нет." : "Здесь появятся назначения и напоминания о сроках.");
      } catch {
        if (!dialog.open || request !== generation) return;
        showStatus("Не удалось загрузить уведомления. Попробуйте обновить список.", true);
      } finally {
        if (request === generation) {
          list.setAttribute("aria-busy", "false");
          reload.disabled = false;
          more.disabled = false;
        }
      }
    }

    async function follow(notification) {
      if (opening) return;
      opening = true;
      showStatus("Открываем заявку…");
      try {
        if (!notification.superseded_at) {
          const { data: readAt, error } = await client.rpc("mark_lead_notification_read", { p_notification_id: notification.id });
          if (error || !readAt) throw error || new Error("Notification unavailable");
        }
      } catch {
        if (dialog.open) {
          showStatus("Не удалось открыть уведомление. Попробуйте ещё раз.", true);
          opening = false;
        }
        return;
      }
      if (!dialog.open) return;
      dialog.close();
      void Promise.resolve().then(() => refresh(workspace.id)).catch(() => {});
      try {
        await openLead(notification.lead_id);
      } catch {
        notify("Не удалось открыть карточку заявки.");
      }
    }

    document.body.append(dialog);
    dialog.showModal();
    changeFilter(false);
  }

  window.OndoLeadNotifications = { open, close };
})();
