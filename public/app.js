"use strict";

const $ = id => document.getElementById(id);
const SOURCE_NAMES = ["Сайт", "Телефон", "Telegram", "Почта", "Другое"];
const STATUSES = { new: "Новая", work: "В работе", won: "Успешно", lost: "Закрыта" };
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
});
const hash = new URLSearchParams(location.hash.slice(1));
const query = new URLSearchParams(location.search);
const initialAuthMode = query.get("mode") === "signup" ? "signup" : "login";
const workflowTemplates = { services: "Услуги", sales: "Продажи", support: "Поддержка" };
const requestedTemplate = query.get("template");
const recoveryReturn = hash.get("type") === "recovery";
const authLinkError = hash.has("error") || hash.has("error_code") || query.has("error");
const cfg = window.ONDO_CONFIG;
const client = cfg?.url && cfg.key && window.supabase
  ? window.supabase.createClient(cfg.url, cfg.key)
  : null;

let user = null;
let workspaces = [];
let workspace = null;
let leads = [];
let selected = null;
let filter = "all";
let assignmentFilter = "all";
let queueState = "";
let fetchGeneration = 0;
let accountGeneration = 0;
let eventsGeneration = 0;
let unreadGeneration = 0;
let deliveryGeneration = 0;
let assignmentGeneration = 0;
let assigningLead = null;
let toastTimer;
let authMode = "login";
let authBusy = false;
let authReady = false;
let workspaceLoading = false;
let leadChannel;
let leadRefreshTimer;
let templateIntent = readLocal("ondo-workflow-intent", null);
if (Object.hasOwn(workflowTemplates, requestedTemplate)) {
  templateIntent = { key: requestedTemplate, expiresAt: Date.now() + 86_400_000 };
}

function readLocal(key, fallback) {
  try {
    return JSON.parse(localStorage.getItem(key)) ?? fallback;
  } catch {
    return fallback;
  }
}

function writeLocal(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The workspace still works when local preferences cannot be saved.
  }
}

function option(value, label) {
  return new Option(label, value);
}

function notify(message) {
  clearTimeout(toastTimer);
  $("toast").textContent = message;
  toastTimer = setTimeout(() => { $("toast").textContent = ""; }, 4000);
}

function isOpen(lead) {
  return lead.status === "new" || lead.status === "work";
}

function isLate(lead, now) {
  return isOpen(lead) && lead.due_at && Date.parse(lead.due_at) <= now;
}

function formatDate(value, fallback = "") {
  const timestamp = Date.parse(value);
  return Number.isNaN(timestamp) ? fallback : dateFormat.format(timestamp);
}

function localDateValue(value) {
  if (!value) return "";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "";
  const offset = date.getTimezoneOffset() * 60_000;
  return new Date(date.getTime() - offset).toISOString().slice(0, 16);
}

function setFilter(value) {
  filter = value;
  render();
}

function render() {
  const now = Date.now();
  const newCount = leads.filter(lead => lead.status === "new").length;
  const lateCount = leads.filter(lead => isLate(lead, now)).length;
  const attentionCount = leads.filter(lead => lead.status === "new" || isLate(lead, now)).length;
  $("metric-attention").textContent = attentionCount;
  renderLaunchOverview(attentionCount);
  $("attention-label").textContent = "Новые: " + newCount + " · Просрочены: " + lateCount;
  $("metric-work").textContent = leads.filter(lead => lead.status === "work").length;
  $("metric-won").textContent = leads.filter(lead => lead.status === "won").length;
  for (const button of document.querySelectorAll("[data-filter]")) {
    button.setAttribute("aria-pressed", String(filter === button.dataset.filter));
  }
  for (const button of document.querySelectorAll("[data-assignment-filter]")) {
    button.setAttribute("aria-pressed", String(assignmentFilter === button.dataset.assignmentFilter));
  }

  const query = $("search").value.trim().toLocaleLowerCase("ru");
  const source = $("source-filter").value;
  const result = leads.filter(lead => {
    const matchesStatus = filter === "all" || lead.status === filter ||
      (filter === "automated" && lead.automation_rule_name) ||
      (filter === "attention" && (lead.status === "new" || isLate(lead, now)));
    const fields = [lead.name, lead.company, lead.contact, lead.request, lead.owner, lead.next_step, lead.automation_rule_name, lead.intake_topic];
    const matchesAssignment = assignmentFilter === "all" ||
      (assignmentFilter === "mine" && lead.assignee_id === user?.id) ||
      (assignmentFilter === "unassigned" && !lead.assignee_id);
    return matchesStatus && matchesAssignment && (!source || lead.source === source) &&
      fields.join(" ").toLocaleLowerCase("ru").includes(query);
  });
  const items = result.map(lead => renderLead(lead, now));
  $("lead-list").replaceChildren(...items);
  $("result-count").textContent = "Показано " + result.length + " из " + leads.length;
  $("export").disabled = leads.length === 0;
  let message = queueState;
  if (!message && !result.length) {
    message = leads.length ? "По этим фильтрам заявок нет." : "Заявок пока нет. Создайте первую или поделитесь формой с клиентами.";
  }
  $("queue-message").textContent = message;
  $("queue-message").hidden = !message;
}

function renderLaunchOverview(attentionCount) {
  const launched = Boolean(workspace?.intake_launch_at);
  const isOwner = Boolean(user && workspace?.owner_id === user.id);
  if (attentionCount == null) attentionCount = Number($("metric-attention").textContent) || 0;
  $("quote-launch-start").hidden = launched || !isOwner;
  $("quote-launch-revisit").hidden = !launched || !isOwner;
  $("attention-start").hidden = !launched || !attentionCount;
  $("public-form-start").hidden = !launched || Boolean(attentionCount);
  if (!launched) {
    $("launch-overview-title").textContent = "Запустите приём заявок";
    $("launch-overview-text").textContent = isOwner
      ? "Выберите форму, Telegram или Gmail и проверьте, как обрабатывается первая заявка."
      : "Владелец пространства подключает каналы. Входящие и уведомления доступны команде по её правам.";
    return;
  }
  $("launch-overview-title").textContent = attentionCount ? "Есть заявки, требующие внимания"
    : workspace.form_enabled ? "Приём настроен" : "Форма на паузе";
  $("launch-overview-text").textContent = attentionCount
    ? "В списке собраны новые заявки и обращения, у которых прошёл срок."
    : workspace.form_enabled ? "Поделитесь ссылкой на форму или проверьте настройки сценария перед следующей заявкой."
    : "Возобновить приём можно в настройках формы для клиентов.";
}

function renderLead(lead, now) {
  const node = $("lead-item").content.firstElementChild.cloneNode(true);
  node.querySelector(".initials").textContent = lead.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("");
  node.querySelector("strong").textContent = lead.name;
  node.querySelector(".lead-request").textContent = lead.request;
  const owner = lead.owner?.trim();
  let ownerLabel = owner ? `${owner} · без назначения` : "Без ответственного";
  if (lead.assignee_id) ownerLabel = lead.assignee_id === user?.id ? "Вы" : owner || "Участник команды";
  node.querySelector("small").textContent = [lead.source, lead.intake_topic, ownerLabel].filter(Boolean).join(" · ");
  node.querySelector(".lead-next").textContent = lead.next_step || "—";
  node.querySelector(".automation-badge").hidden = !lead.automation_rule_name;
  const badge = node.querySelector(".badge");
  badge.textContent = STATUSES[lead.status];
  badge.dataset.status = lead.status;
  const date = node.querySelector(".lead-date");
  if (isLate(lead, now)) {
    date.textContent = "Срок прошёл";
    date.classList.add("late");
  } else {
    date.textContent = lead.due_at && isOpen(lead)
      ? "До " + formatDate(lead.due_at)
      : formatDate(lead.created_at);
  }
  node.querySelector("button").addEventListener("click", () => openLead(lead));
  return node;
}

async function loadLeadList(quiet = false) {
  const generation = ++fetchGeneration;
  if (!user || !workspace) {
    leads = [];
    queueState = "";
    render();
    return;
  }
  const workspaceId = workspace.id;
  if (!quiet) {
    queueState = "Загружаем заявки…";
    render();
  }

  const results = [];
  const pageSize = 250;
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await client.from("leads").select("*").eq("workspace_id", workspaceId).eq("is_test", false)
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(start, start + pageSize - 1);
    if (generation !== fetchGeneration) return;
    if (error) {
      if (!quiet || queueState) {
        queueState = "Заявки не загрузились. Нажмите «Обновить», чтобы повторить.";
        render();
      }
      return;
    }
    results.push(...data);
    if (data.length < pageSize) break;
  }
  leads = results;
  queueState = "";
  render();
}

function watchLeadList(workspaceId) {
  clearTimeout(leadRefreshTimer);
  if (leadChannel) void client.removeChannel(leadChannel);
  leadChannel = null;
  if (!workspaceId) return;
  const scope = { schema: "public", table: "leads", filter: `workspace_id=eq.${workspaceId}` };
  const refreshQueue = event => {
    if (workspace?.id !== workspaceId || document.hidden || event.new?.is_test) return;
    if (selected && event.new?.id === selected.id && assigningLead !== selected &&
      event.new.assignment_revision > (selected.assignment_revision ?? 0)) {
      showLeadAssignmentChange(selected, event.new);
    }
    clearTimeout(leadRefreshTimer);
    leadRefreshTimer = setTimeout(() => { void loadLeadList(true); }, 400);
  };
  leadChannel = client.channel(`leads:${workspaceId}`)
    .on("postgres_changes", { event: "INSERT", ...scope }, refreshQueue)
    .on("postgres_changes", { event: "UPDATE", ...scope }, refreshQueue)
    .on("postgres_changes", {
    event: "*", schema: "public", table: "lead_notifications", filter: `workspace_id=eq.${workspaceId}`
  }, (event) => {
    if (workspace?.id !== workspaceId || document.hidden) return;
    void loadUnreadNotifications();
    if (selected && event.new?.lead_id === selected.id && event.new?.notice_kind === "assignment") void loadLeadDelivery(selected);
  }).subscribe();
}

function showUnread(count) {
  for (const id of ["notifications-badge", "notifications-start-badge"]) {
    const badge = $(id);
    badge.hidden = !count;
    badge.textContent = count > 99 ? "99+" : String(count || "");
  }
}

async function loadUnreadNotifications(workspaceId = workspace?.id) {
  if (workspace?.id !== workspaceId) return;
  const generation = ++unreadGeneration;
  if (!workspaceId || !user) {
    showUnread(0);
    return;
  }
  const { count, error } = await client.from("lead_notifications").select("id", { count: "exact", head: true })
    .eq("workspace_id", workspaceId).eq("recipient_id", user.id).is("read_at", null).is("superseded_at", null);
  if (generation === unreadGeneration && !error) showUnread(count);
}

function renderAccount() {
  const showCabin = authReady && Boolean(user) && authMode !== "recovery";
  $("app-loading").hidden = authReady;
  $("auth-dialog").hidden = !authReady || showCabin;
  $("app-frame").hidden = !showCabin;
  const activeTemplate = selectedWorkflowTemplate();
  $("auth-template").hidden = !activeTemplate || (authMode !== "signup" && authMode !== "login");
  $("auth-template-name").textContent = activeTemplate ? `Сценарий «${workflowTemplates[activeTemplate]}»` : "";
  $("account-email").textContent = user?.email || "";
  $("workspace-nav").hidden = !workspace;
  $("workspace-actions").hidden = !workspace;
  $("settings").hidden = !workspace;
  $("share-form").hidden = !workspace;
  $("refresh").hidden = !workspace;
  $("workspaces").replaceChildren(
    ...workspaces.map(row => option(row.id, row.name)),
    option("create", "+ Новое пространство")
  );
  if (workspace) $("workspaces").value = workspace.id;
  $("workspace-label").hidden = !workspace;
  $("workspace-loading").hidden = !showCabin || !workspaceLoading;
  $("welcome").hidden = !showCabin || workspaceLoading || Boolean(workspace);
  $("workspace-view").hidden = !showCabin || !workspace;
  renderLaunchOverview();
}

async function loadWorkspaces(preferredId) {
  if (!user) return;
  const generation = ++accountGeneration;
  const { data, error } = await client.from("workspaces").select("*").order("name");
  if (generation !== accountGeneration) return;
  workspaceLoading = false;
  if (error) {
    $("welcome-title").textContent = "Рабочие пространства не загрузились";
    $("first-workspace").textContent = "Повторить";
    $("first-workspace").dataset.retry = "true";
    renderAccount();
    notify("Проверьте соединение и повторите загрузку");
    return;
  }
  delete $("first-workspace").dataset.retry;
  $("first-workspace").textContent = "Создать пространство";
  $("welcome-title").textContent = "Создайте пространство для заявок";
  const oldId = workspace?.id;
  workspaces = data;
  workspace = data.find(row => row.id === (preferredId || oldId || readLocal("ondo-workspace", null))) || data[0] || null;
  if (workspace) writeLocal("ondo-workspace", workspace.id);
  if (oldId !== workspace?.id) {
    window.OndoAutomation?.close();
    window.OndoChannels?.close();
    window.OndoWorkspace?.close();
    window.OndoIntakeSetup?.close();
    window.OndoWorkflowLibrary?.close();
    window.OndoQuoteLaunch?.close();
    window.OndoChannelLaunch?.close();
    window.OndoLeadNotifications?.close();
    $("lead-dialog").close();
    showUnread(0);
    watchLeadList(workspace?.id);
    ++fetchGeneration;
    leads = [];
    resetFilters();
  }
  renderAccount();
  openRequestedWorkflow();
  void loadUnreadNotifications();
  await loadLeadList();
}

function onSession(session, event) {
  const nextUser = session?.user ?? null;
  const first = !authReady;
  const changed = nextUser?.id !== user?.id;
  authReady = true;
  if (first || changed) workspaceLoading = Boolean(nextUser);

  if (changed) {
    ++accountGeneration;
    ++fetchGeneration;
    user = nextUser;
    workspace = null;
    watchLeadList(null);
    void loadUnreadNotifications();
    workspaces = [];
    leads = [];
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    resetFilters();
  }

  if (nextUser && (event === "PASSWORD_RECOVERY" || (first && recoveryReturn))) {
    enterAuth("recovery");
  } else if (first || changed) {
    enterAuth(nextUser ? "login" : initialAuthMode, !nextUser);
    if (!nextUser && authLinkError) {
      setMessage($("auth-form").querySelector("[data-error]"), "Ссылка истекла или уже использована. Запросите новую через «Забыли пароль?» или повторите регистрацию.");
    }
  }

  if (nextUser && (first || changed)) void loadWorkspaces();
}

function resetFilters() {
  filter = "all";
  assignmentFilter = "all";
  $("search").value = "";
  $("source-filter").value = "";
}

function setMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function enterAuth(mode, focus = true) {
  authMode = mode;
  const signup = mode === "signup";
  const reset = mode === "reset";
  const recovery = mode === "recovery";
  $("auth-title").textContent = recovery ? "Новый пароль" : reset ? "Восстановление пароля" : signup ? "Аккаунт Ondo" : "Вход в Ondo";
  $("auth-submit").textContent = recovery ? "Сохранить пароль" : reset ? "Отправить ссылку" : signup ? "Создать аккаунт" : "Войти";
  $("auth-email-label").hidden = recovery;
  $("auth-form").elements.email.required = !recovery;
  $("auth-password-label").hidden = reset;
  const password = $("auth-form").elements.password;
  password.required = !reset;
  password.value = "";
  password.minLength = signup || recovery ? 8 : 1;
  password.autocomplete = signup || recovery ? "new-password" : "current-password";
  $("auth-switch").textContent = mode === "login" ? "Создать аккаунт" : "Вернуться ко входу";
  $("auth-switch").hidden = recovery;
  $("auth-reset").hidden = reset || recovery;
  setMessage($("auth-form").querySelector("[data-error]"), "");
  setMessage($("auth-message"), "");
  renderAccount();
  if (focus && !$("auth-dialog").hidden) {
    const field = recovery ? password : $("auth-form").elements.email;
    field.focus();
  }
}

async function submitAuth(event) {
  event.preventDefault();
  if (!client || authBusy) return;
  authBusy = true;
  const form = event.currentTarget;
  const values = new FormData(form);
  const email = String(values.get("email") || "").trim();
  const password = String(values.get("password") || "");
  const redirect = new URL("./", location.href).href;
  const errorTarget = form.querySelector("[data-error]");
  setMessage(errorTarget, "");
  setMessage($("auth-message"), "");
  $("auth-submit").disabled = true;
  try {
    if (authMode === "login") {
      const { error } = await client.auth.signInWithPassword({ email, password });
      if (error) {
        setMessage(errorTarget, error.code === "email_not_confirmed" ? "Подтвердите адрес по ссылке из письма." : "Не удалось войти. Проверьте адрес и пароль.");
      }
    } else if (authMode === "signup") {
      const { data, error } = await client.auth.signUp({ email, password, options: { emailRedirectTo: redirect } });
      if (error) setMessage(errorTarget, "Не удалось создать аккаунт или отправить письмо. Повторите позже.");
      else if (!data.session) {
        if (selectedWorkflowTemplate()) writeLocal("ondo-workflow-intent", templateIntent);
        setMessage($("auth-message"), "Если адрес доступен для регистрации, мы отправили письмо для подтверждения.");
      }
    } else if (authMode === "reset") {
      const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: redirect });
      if (error) setMessage(errorTarget, "Письмо пока не удалось отправить.");
      else setMessage($("auth-message"), "Если аккаунт существует, ссылка для восстановления придёт на почту.");
    } else {
      const { error } = await client.auth.updateUser({ password });
      if (error) setMessage(errorTarget, "Пароль не сохранён. Проверьте требования к паролю и попробуйте снова.");
      else {
        enterAuth("login", false);
        notify("Пароль сохранён");
      }
    }
  } catch {
    setMessage(errorTarget, "Проверьте соединение и попробуйте снова.");
  } finally {
    authBusy = false;
    $("auth-submit").disabled = false;
  }
}

async function withForm(event, action, errorText) {
  event.preventDefault();
  const form = event.currentTarget;
  const submit = form.querySelector("button[type=submit]");
  if (submit.disabled) return;
  const error = form.querySelector("[data-error]");
  setMessage(error, "");
  submit.disabled = true;
  try {
    await action(new FormData(form), form);
  } catch {
    setMessage(error, errorText);
  } finally {
    submit.disabled = false;
  }
}

function fields(data, keys) {
  return Object.fromEntries(keys.map(key => [key, String(data.get(key) || "").trim()]));
}

function dateAndAmount(data) {
  const value = data.get("due_at");
  return { due_at: value ? new Date(value).toISOString() : null, amount: Number(data.get("amount") || 0) };
}

async function addLead(data, form) {
  const values = fields(data, ["name", "company", "contact", "source", "request", "owner"]);
  if (!values.name || !values.request) throw new Error("Missing required field");
  values.amount = Number(data.get("amount") || 0);
  values.status = "new";
  if (!user || !workspace) throw new Error("Workspace unavailable");
  const { error } = await client.from("leads").insert({ ...values, workspace_id: workspace.id });
  if (error) throw error;
  form.reset();
  $("new-dialog").close();
  resetFilters();
  await loadLeadList();
  notify("Заявка добавлена");
}

function openLead(lead) {
  selected = lead;
  $("lead-title").textContent = lead.name;
  $("lead-origin").textContent = [lead.is_test ? "Пробная заявка" : lead.source, formatDate(lead.created_at)].filter(Boolean).join(" · ");
  $("lead-request").textContent = lead.request;
  $("lead-intake").hidden = !lead.intake_topic;
  $("lead-intake-title").textContent = lead.intake_topic || "";
  const answers = (lead.intake_answers || []).map(({ label, value }) => {
    const question = document.createElement("dt");
    question.textContent = label;
    const response = document.createElement("dd");
    response.textContent = value;
    const row = document.createElement("div");
    row.append(question, response);
    return row;
  });
  $("lead-answers").replaceChildren(...answers);
  setMessage($("lead-automation"), lead.automation_rule_name ? "Применено правило «" + lead.automation_rule_name + "»" : "");
  $("lead-contact").textContent = lead.contact || "Не указан";
  $("lead-company").textContent = lead.company || "Не указана";
  const edit = $("lead-edit");
  const controls = edit.elements;
  for (const field of ["status", "owner", "next_step", "amount"]) controls[field].value = lead[field] ?? "";
  controls.due_at.value = localDateValue(lead.due_at);
  $("note-form").reset();
  for (const error of $("lead-dialog").querySelectorAll("[data-error]")) setMessage(error, "");
  if (!$("lead-dialog").open) $("lead-dialog").showModal();
  void loadLeadAssignment(lead);
  void loadEvents(lead);
  void loadLeadDelivery(lead);
}

async function openLeadById(id) {
  if (!workspace || !user) return;
  const workspaceId = workspace.id;
  const { data, error } = await client.from("leads").select("*").eq("workspace_id", workspaceId).eq("id", id).maybeSingle();
  if (workspace?.id !== workspaceId) return;
  if (error || !data) {
    notify("Заявка не открылась. Попробуйте ещё раз.");
    return;
  }
  openLead(data);
}

function syncAssignmentSubmit() {
  const recipient = $("lead-assignment-recipient");
  const submit = $("lead-assignment-submit");
  submit.disabled = recipient.disabled || !selected || assigningLead === selected ||
    (recipient.value || null) === (selected.assignee_id || null);
  submit.textContent = recipient.value
    ? selected?.assignee_id ? "Передать заявку" : "Назначить"
    : "Снять назначение";
}

async function loadLeadAssignment(lead) {
  const generation = ++assignmentGeneration;
  const form = $("lead-assignment-form");
  const recipient = $("lead-assignment-recipient");
  const edit = $("lead-edit").elements;
  const status = $("lead-assignment-status");
  const error = $("lead-assignment-error");
  const mine = lead.assignee_id === user?.id;
  const canTransfer = workspace?.owner_id === user?.id || mine;
  const claimOnly = !canTransfer && !lead.assignee_id;
  const editable = !lead.is_test && (canTransfer || claimOnly);
  $("lead-assignment-panel").hidden = false;
  $("lead-assignee").textContent = lead.assignee_id ? (mine ? "Вы" : lead.owner || "Участник команды") : "Без ответственного";
  $("lead-owner-field").hidden = edit.owner.disabled = Boolean(lead.assignee_id);
  form.hidden = !editable;
  recipient.replaceChildren(option("", claimOnly ? "Выберите себя" : "Без ответственного"));
  recipient.disabled = true;
  syncAssignmentSubmit();
  setMessage(error, "");
  if (!editable) {
    setMessage(status, lead.is_test ? "Назначение зафиксировано при проверке." : "Передать заявку может её ответственный или владелец пространства.");
    return;
  }
  setMessage(status, "Загружаем участников…");
  const workspaceId = workspace.id;
  try {
    const { data: members, error: rosterError } = await client.rpc("list_workspace_members", { p_workspace_id: workspaceId });
    if (generation !== assignmentGeneration || selected !== lead || workspace?.id !== workspaceId) return;
    if (rosterError || !Array.isArray(members)) throw rosterError || new Error("Members unavailable");
    const visibleMembers = claimOnly ? members.filter(member => member.user_id === user.id) : members;
    for (const member of visibleMembers) {
      if (member.user_id && member.email) {
        recipient.add(option(member.user_id, member.user_id === user.id ? `${member.email} · вы` : member.email));
      }
    }
    recipient.value = lead.assignee_id || "";
    recipient.disabled = false;
    syncAssignmentSubmit();
    setMessage(status, claimOnly ? "Назначьте себя ответственным за заявку." : "Новый ответственный получит уведомление в Ondo.");
  } catch {
    if (generation === assignmentGeneration) {
      setMessage(status, "");
      setMessage(error, "Участники не загрузились. Откройте карточку ещё раз.");
    }
  }
}

function showLeadAssignmentChange(lead, saved) {
  lead.assignee_id = saved.assignee_id;
  lead.assignment_revision = saved.assignment_revision;
  lead.owner = saved.owner;
  $("lead-edit").elements.owner.value = lead.owner || "";
  void loadLeadAssignment(lead);
  void loadLeadDelivery(lead);
  void loadEvents(lead);
}

async function submitLeadAssignment(event) {
  event.preventDefault();
  const lead = selected;
  const workspaceId = workspace?.id;
  const recipient = $("lead-assignment-recipient");
  const errorBox = $("lead-assignment-error");
  if (!lead || !workspaceId || $("lead-assignment-submit").disabled) return;

  const assignment = recipient.value || null;
  assigningLead = lead;
  recipient.disabled = true;
  syncAssignmentSubmit();
  setMessage(errorBox, "");
  let reloading = false;
  const isCurrent = () => selected === lead && workspace?.id === workspaceId;
  try {
    const { data, error } = await client.rpc("assign_lead", {
      p_workspace_id: workspaceId, p_lead_id: lead.id, p_recipient_id: assignment,
      p_expected_revision: lead.assignment_revision ?? 0
    });
    if (error || !data?.id) throw error || new Error("Assignment unavailable");
    if (isCurrent()) {
      reloading = true;
      showLeadAssignmentChange(lead, data);
      notify(assignment ? "Ответственный назначен" : "Назначение снято");
    }
    if (workspace?.id === workspaceId) {
      void loadLeadList(true);
      void loadUnreadNotifications(workspaceId);
    }
  } catch (error) {
    if (!isCurrent()) return;
    if (error?.code === "40001") {
      try {
        const { data } = await client.from("leads").select("id,assignee_id,assignment_revision,owner")
          .eq("workspace_id", workspaceId).eq("id", lead.id).maybeSingle();
        if (!isCurrent()) return;
        if (data) {
          reloading = true;
          showLeadAssignmentChange(lead, data);
          void loadLeadList(true);
          notify("Ответственный уже изменился");
        }
      } catch {
        // Keep the existing assignment visible until the workspace can reconnect.
      }
      if (!reloading) setMessage(errorBox, "Ответственный уже изменился. Откройте карточку ещё раз.");
    } else {
      const message = {
        assignment_forbidden: "Право на передачу заявки изменилось. Откройте карточку ещё раз.",
        assignment_recipient_unavailable: "Участник больше недоступен. Откройте карточку ещё раз."
      }[error?.message];
      setMessage(errorBox, message || "Назначение не сохранилось. Попробуйте ещё раз.");
    }
  } finally {
    if (assigningLead === lead) assigningLead = null;
    if (isCurrent() && !reloading) recipient.disabled = false;
    if (isCurrent()) syncAssignmentSubmit();
  }
}

async function loadLeadDelivery(lead) {
  const generation = ++deliveryGeneration;
  const panel = $("lead-delivery");
  const message = $("lead-delivery-text");
  panel.hidden = true;
  if (!lead.assignee_id || !user || !workspace) return;
  const { data, error } = await client.from("lead_notifications").select("recipient_name,created_at,read_at")
    .eq("workspace_id", workspace.id).eq("lead_id", lead.id).eq("notice_kind", "assignment").is("superseded_at", null).maybeSingle();
  if (generation !== deliveryGeneration || selected?.id !== lead.id) return;
  if (!data && !error) return;
  message.textContent = error ? "Статус доставки не загрузился." : [
    data.recipient_name,
    "Доставлено " + formatDate(data.created_at),
    data.read_at ? "Открыто " + formatDate(data.read_at) : "Ожидает открытия"
  ].join(" · ");
  panel.hidden = false;
}

async function loadEvents(lead) {
  const generation = ++eventsGeneration;
  if (!user || !workspace) return;
  $("events").textContent = "Загружаем историю…";
  const { data: events, error } = await client.from("lead_events").select("*").eq("workspace_id", workspace.id)
    .eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(50);
  if (generation !== eventsGeneration) return;
  if (error) {
    $("events").textContent = "История не загрузилась. Откройте заявку снова.";
    return;
  }
  $("events").replaceChildren(...events.map(event => {
    const entry = document.createElement("li");
    let title = "Заявка создана";
    if (event.kind === "note") title = event.note;
    if (event.kind === "status_changed") title = "Статус изменён: " + STATUSES[event.new_status];
    if (event.kind === "automation_applied") title = "Применено правило «" + event.note + "»";
    if (event.kind === "assignment_changed") title = "Назначение · " + event.note;
    const label = document.createElement("span");
    label.textContent = title;
    const time = document.createElement("time");
    time.textContent = formatDate(event.created_at);
    if (event.created_at) time.dateTime = event.created_at;
    entry.append(label, time);
    return entry;
  }));
}

async function saveLead(data) {
  const lead = selected;
  if (!lead) return;
  const values = { ...fields(data, ["status", "next_step"]), ...dateAndAmount(data) };
  if (!lead.assignee_id && data.has("owner")) Object.assign(values, fields(data, ["owner"]));
  if (!user || !workspace) throw new Error("Workspace unavailable");
  let update = client.from("leads").update(values).eq("id", lead.id).eq("workspace_id", workspace.id);
  if (Object.hasOwn(values, "owner")) update = update.eq("assignment_revision", lead.assignment_revision ?? 0);
  const { data: updated, error } = await update.select("id").single();
  if (error || !updated) throw error || new Error("Lead unavailable");
  if (selected === lead) {
    Object.assign(lead, values);
    setMessage($("lead-edit").querySelector("[data-error]"), "");
    await loadEvents(lead);
  }
  await loadLeadList();
  if (selected === lead) $("lead-edit").querySelector("button[type=submit]").textContent = "Изменения сохранены";
}

async function saveNote(data, form) {
  const lead = selected;
  const note = String(data.get("note") || "").trim();
  if (!lead || !note) throw new Error("Empty note");
  if (!user || !workspace) throw new Error("Workspace unavailable");
  const { error } = await client.rpc("add_lead_note", { p_lead_id: lead.id, p_note: note });
  if (error) throw error;
  if (selected === lead) {
    form.reset();
    await loadEvents(lead);
  }
}

async function createWorkspace(data, form) {
  const name = String(data.get("name") || "").trim();
  if (!name || !user) throw new Error("Missing company");
  const { data: created, error } = await client.rpc("create_workspace", { p_name: name });
  if (error || !created?.id) throw error || new Error("No workspace ID");
  form.reset();
  $("create-dialog").close();
  await loadWorkspaces(created.id);
  notify("Рабочее пространство создано");
}

function exportLeads() {
  const quote = value => {
    let cell = String(value ?? "");
    if (typeof value !== "number" && /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(cell)) cell = "'" + cell;
    return '"' + cell.replaceAll('"', '""') + '"';
  };
  const labels = ["Клиент", "Компания", "Контакт", "Обращение", "Канал", "Ответственный", "Статус", "Сумма", "Следующий шаг", "Срок"];
  const values = leads.map(lead => [lead.name, lead.company, lead.contact, lead.request, lead.source, lead.owner,
    STATUSES[lead.status], Number(lead.amount), lead.next_step, formatDate(lead.due_at)]);
  const csv = [labels, ...values].map(line => line.map(quote).join(";")).join("\r\n");
  const url = URL.createObjectURL(new Blob(["\uFEFF", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = "ondo-zayavki.csv";
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function openWorkspacePanel(section) {
  if (workspace && window.OndoWorkspace) {
    window.OndoWorkspace.open({ client, workspace, user, refresh: loadWorkspaces, notify, section });
  }
}

function openChannels() {
  if (workspace && user) window.OndoChannels?.open({ client, workspace, user, notify,
    openLaunch: window.OndoChannelLaunch ? openLaunchChannel : undefined });
}

function openNotifications() {
  if (workspace && user) window.OndoLeadNotifications?.open({ client, workspace, user, notify,
    openLead: openLeadById, refresh: loadUnreadNotifications });
}

function openQuoteLaunch() {
  if (!user || workspace?.owner_id !== user.id) return;
  window.OndoQuoteLaunch?.open({ client, workspace, user, notify, refresh: loadWorkspaces,
    openNotifications, openLead: openLeadById, openRules: openAutomation,
    openChannel: window.OndoChannelLaunch ? openLaunchChannel : undefined,
    openSettings: () => openWorkspacePanel("settings") });
}

function openLaunchChannel(channel) {
  if (!user || workspace?.owner_id !== user.id) return;
  window.OndoChannelLaunch?.open({ client, workspace, user, channel, notify, back: openQuoteLaunch,
    openLead: openLeadById, openRules: openAutomation, openChannels });
}

function openAutomation() {
  if (workspace && user) {
    window.OndoAutomation?.open({ client, workspace, user, notify, sources: SOURCE_NAMES });
  }
}

function openIntakeSetup() {
  if (!workspace || !user) return;
  window.OndoIntakeSetup?.open({ client, workspace, user, notify,
    refresh: refreshIntakeSettings,
    openRules: openAutomation
  });
}

function refreshIntakeSettings(id, saved) {
  if (workspace?.id !== id) return;
  if (!saved) return loadWorkspaces(id);
  Object.assign(workspace, saved);
  renderAccount();
}

function openWorkflowLibrary(template) {
  if (!workspace || !user) return;
  window.OndoWorkflowLibrary?.open({ client, workspace, user, notify, template,
    refresh: refreshIntakeSettings, openIntake: openIntakeSetup, openRules: openAutomation });
}

function selectedWorkflowTemplate() {
  if (!Object.hasOwn(workflowTemplates, templateIntent?.key) || !(templateIntent.expiresAt > Date.now())) return null;
  return templateIntent.key;
}

function clearWorkflowIntent() {
  templateIntent = null;
  writeLocal("ondo-workflow-intent", null);
  const currentUrl = new URL(location.href);
  if (currentUrl.searchParams.has("template")) {
    currentUrl.searchParams.delete("template");
    history.replaceState(history.state, "", currentUrl);
  }
}

function openRequestedWorkflow() {
  const template = selectedWorkflowTemplate();
  if (!template || !user || workspace?.owner_id !== user.id || authMode === "recovery" || !window.OndoWorkflowLibrary) return;
  openWorkflowLibrary(template);
  clearWorkflowIntent();
}

$("today").textContent = new Intl.DateTimeFormat("ru-RU", { weekday: "long", day: "numeric", month: "long" }).format(new Date());
for (const select of document.querySelectorAll("[data-sources], #source-filter")) {
  SOURCE_NAMES.forEach(name => select.add(option(name, name)));
}
for (const select of document.querySelectorAll("[data-statuses]")) {
  Object.entries(STATUSES).forEach(([key, name]) => select.add(option(key, name)));
}
for (const button of document.querySelectorAll("button[data-close]")) {
  button.onclick = () => button.closest("dialog").close();
}
for (const button of document.querySelectorAll("[data-filter]")) {
  button.onclick = () => setFilter(filter === button.dataset.filter ? "all" : button.dataset.filter);
}
for (const button of document.querySelectorAll("[data-assignment-filter]")) {
  button.onclick = () => {
    assignmentFilter = button.dataset.assignmentFilter;
    render();
  };
}
$("lead-dialog").addEventListener("close", () => {
  ++eventsGeneration;
  ++deliveryGeneration;
  ++assignmentGeneration;
  selected = null;
  $("lead-edit").querySelector("button[type=submit]").textContent = "Сохранить изменения";
});
$("lead-edit").addEventListener("input", () => {
  $("lead-edit").querySelector("button[type=submit]").textContent = "Сохранить изменения";
});
$("lead-assignment-recipient").addEventListener("change", syncAssignmentSubmit);
$("lead-assignment-form").addEventListener("submit", submitLeadAssignment);
$("settings").onclick = () => openWorkspacePanel("settings");
$("share-form").onclick = $("public-form-start").onclick = () => openWorkspacePanel("form");
$("channels-start").onclick = openChannels;
$("automation-start").onclick = openAutomation;
$("intake-start").onclick = openIntakeSetup;
$("workflow-start").onclick = () => openWorkflowLibrary();
$("notifications-nav").onclick = $("notifications-start").onclick = openNotifications;
$("quote-launch-start").onclick = $("quote-launch-revisit").onclick = openQuoteLaunch;
$("attention-start").onclick = () => {
  setFilter("attention");
  $("queue-title").scrollIntoView({ block: "start" });
};
$("search").oninput = $("source-filter").onchange = render;
$("export").onclick = exportLeads;
$("refresh").onclick = () => void loadLeadList();
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !user || !workspace) return;
  void loadLeadList(true);
  void loadUnreadNotifications();
});
$("add-lead").onclick = () => $("new-dialog").showModal();
$("first-workspace").onclick = () => {
  if ($("first-workspace").dataset.retry) void loadWorkspaces();
  else $("create-dialog").showModal();
};
$("workspaces").onchange = () => {
  const value = $("workspaces").value;
  if (value === "create") {
    $("workspaces").value = workspace.id;
    $("create-dialog").showModal();
  } else {
    void loadWorkspaces(value);
  }
};
$("sign-in").onclick = async () => {
  if (!user) return;
  $("sign-in").disabled = true;
  try {
    const { error } = await client.auth.signOut({ scope: "local" });
    if (error) throw error;
    location.assign(new URL("./", location.href));
  } catch {
    $("sign-in").disabled = false;
    notify("Не удалось выйти. Попробуйте снова.");
  }
};
$("auth-switch").onclick = () => { if (!authBusy) enterAuth(authMode === "login" ? "signup" : "login"); };
$("auth-reset").onclick = () => { if (!authBusy) enterAuth("reset"); };
$("auth-template-clear").onclick = () => {
  clearWorkflowIntent();
  renderAccount();
  $("auth-form").elements.email.focus();
};
$("auth-form").addEventListener("submit", submitAuth);
$("new-form").addEventListener("submit", event => withForm(event, addLead, "Заявку не удалось добавить. Проверьте поля и соединение."));
$("lead-edit").addEventListener("submit", event => withForm(event, saveLead, "Не удалось сохранить изменения."));
$("note-form").addEventListener("submit", event => withForm(event, saveNote, "Не удалось сохранить заметку."));
$("create-form").addEventListener("submit", event => withForm(event, createWorkspace, "Не удалось создать пространство. Проверьте название и соединение."));
document.addEventListener("keydown", event => {
  if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || document.querySelector("dialog[open]")) return;
  if (event.target instanceof HTMLElement && (event.target.matches("input,textarea,select") || event.target.isContentEditable)) return;
  if (!$("workspace-view").hidden) {
    event.preventDefault();
    $("search").focus();
  }
});
renderAccount();
void loadLeadList();

if (client) {
  client.auth.onAuthStateChange((event, session) => {
    setTimeout(() => onSession(session, event), 0);
  });
} else {
  authReady = true;
  enterAuth(initialAuthMode, false);
  $("auth-submit").disabled = true;
  setMessage($("auth-form").querySelector("[data-error]"), "Сервис входа недоступен. Обновите страницу через несколько секунд.");
}

