"use strict";

const $ = id => document.getElementById(id);
const SOURCE_NAMES = ["Сайт", "Телефон", "Telegram", "Почта", "Другое"];
const STATUSES = { new: "Новая", work: "В работе", won: "Успешно", lost: "Закрыта" };
const SAMPLE = [
  ["Мария Иванова", "Нужен сайт для записи клиентов", "Сайт", "new", 85000, "Уточнить число филиалов"],
  ["Илья Петров", "Записаться на консультацию", "Телефон", "new", 5000, "Предложить время"],
  ["Анна Смирнова", "Уточнить стоимость интеграции", "Telegram", "new", 120000, ""],
  ["Денис Козлов", "Обсудить обслуживание на год", "Почта", "work", 48000, "Отправить смету"],
  ["Ольга Волкова", "Перенести запись на пятницу", "Телефон", "work", 0, "Подтвердить новое время"],
  ["Роман Беляев", "Получить расчёт стоимости", "Сайт", "won", 25000, ""]
];
const dateFormat = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"
});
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
let queueState = "";
let fetchGeneration = 0;
let accountGeneration = 0;
let eventsGeneration = 0;
let toastTimer;
let authMode = "login";
let authBusy = false;
let authRequested = false;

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
    notify("Браузер заблокировал сохранение демо-данных");
  }
}

function demoLeads() {
  const saved = readLocal("ondo-leads", null);
  if (Array.isArray(saved)) {
    return saved.filter(row => row && Object.hasOwn(STATUSES, row.status));
  }
  return SAMPLE.map(([name, request, source, status, amount, next_step], index) => ({
    id: String(index + 1), name, request, source, status, amount, next_step,
    owner: index % 2 ? "Александр" : "", company: "", contact: "",
    created_at: new Date(Date.now() - (index + 1) * 3_600_000).toISOString(),
    due_at: index === 3 ? new Date(Date.now() - 3_600_000).toISOString() : null
  }));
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
  $("metric-attention").textContent = leads.filter(lead => lead.status === "new" || isLate(lead, now)).length;
  $("attention-label").textContent = "Новые: " + newCount + " · Просрочены: " + lateCount;
  $("metric-work").textContent = leads.filter(lead => lead.status === "work").length;
  $("metric-won").textContent = leads.filter(lead => lead.status === "won").length;
  for (const button of document.querySelectorAll("[data-filter]")) {
    button.setAttribute("aria-pressed", String(filter === button.dataset.filter));
  }

  const query = $("search").value.trim().toLocaleLowerCase("ru");
  const source = $("source-filter").value;
  const result = leads.filter(lead => {
    const matchesStatus = filter === "all" || lead.status === filter ||
      (filter === "attention" && (lead.status === "new" || isLate(lead, now)));
    const fields = [lead.name, lead.company, lead.contact, lead.request, lead.owner, lead.next_step];
    return matchesStatus && (!source || lead.source === source) &&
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

function renderLead(lead, now) {
  const node = $("lead-item").content.firstElementChild.cloneNode(true);
  node.querySelector(".initials").textContent = lead.name.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join("");
  node.querySelector("strong").textContent = lead.name;
  node.querySelector(".lead-request").textContent = lead.request;
  node.querySelector("small").textContent = [lead.source, lead.owner, lead.next_step].filter(Boolean).join(" · ");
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
      : formatDate(lead.created_at, lead.date || "");
  }
  node.querySelector("button").addEventListener("click", () => openLead(lead));
  return node;
}

async function loadLeadList() {
  const generation = ++fetchGeneration;
  if (!user || !workspace) {
    leads = user ? [] : demoLeads();
    queueState = "";
    render();
    return;
  }
  const workspaceId = workspace.id;
  queueState = "Загружаем заявки…";
  render();

  const results = [];
  const pageSize = 250;
  for (let start = 0; ; start += pageSize) {
    const { data, error } = await client.from("leads").select("*").eq("workspace_id", workspaceId)
      .order("created_at", { ascending: false }).order("id", { ascending: false })
      .range(start, start + pageSize - 1);
    if (generation !== fetchGeneration) return;
    if (error) {
      queueState = "Заявки не загрузились. Нажмите «Обновить», чтобы повторить.";
      render();
      return;
    }
    results.push(...data);
    if (data.length < pageSize) break;
  }
  leads = results;
  queueState = "";
  render();
}

function renderAccount() {
  $("demo-tag").hidden = Boolean(user);
  $("sign-in").textContent = user ? "Выйти" : "Войти";
  $("settings").hidden = !workspace;
  $("share-form").hidden = !workspace;
  $("refresh").hidden = !workspace;
  $("workspaces").replaceChildren(
    ...workspaces.map(row => option(row.id, row.name)),
    option("create", "+ Новое пространство")
  );
  if (workspace) $("workspaces").value = workspace.id;
  $("workspace-label").hidden = !workspace;
  $("welcome").hidden = !user || Boolean(workspace);
  $("workspace-view").hidden = Boolean(user && !workspace);
}

async function loadWorkspaces(preferredId) {
  if (!user) return;
  const generation = ++accountGeneration;
  const { data, error } = await client.from("workspaces").select("*").order("name");
  if (generation !== accountGeneration) return;
  if (error) {
    $("welcome-title").textContent = "Рабочие пространства не загрузились";
    $("first-workspace").textContent = "Повторить";
    $("first-workspace").dataset.retry = "true";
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
    ++fetchGeneration;
    leads = [];
    resetFilters();
  }
  renderAccount();
  await loadLeadList();
}

function onSession(session) {
  const nextUser = session?.user ?? null;
  if (nextUser?.id === user?.id) return;
  ++accountGeneration;
  ++fetchGeneration;
  user = nextUser;
  workspace = null;
  workspaces = [];
  leads = [];
  for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
  resetFilters();
  renderAccount();
  if (user) void loadWorkspaces();
  else void loadLeadList();
}

function resetFilters() {
  filter = "all";
  $("search").value = "";
  $("source-filter").value = "";
}

function setMessage(element, message) {
  element.textContent = message;
  element.hidden = !message;
}

function enterAuth(mode) {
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
  if (!$("auth-dialog").open) $("auth-dialog").showModal();
}

async function submitAuth(event) {
  event.preventDefault();
  if (!client || authBusy) return;
  authBusy = true;
  const form = event.currentTarget;
  const values = new FormData(form);
  const email = String(values.get("email") || "").trim();
  const password = String(values.get("password") || "");
  const redirect = new URL(location.pathname, location.origin).href;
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
      else if (!data.session) setMessage($("auth-message"), "Если адрес доступен для регистрации, мы отправили письмо для подтверждения.");
    } else if (authMode === "reset") {
      const { error } = await client.auth.resetPasswordForEmail(email, { redirectTo: redirect });
      if (error) setMessage(errorTarget, "Письмо пока не удалось отправить.");
      else setMessage($("auth-message"), "Если аккаунт существует, ссылка для восстановления придёт на почту.");
    } else {
      const { error } = await client.auth.updateUser({ password });
      if (error) setMessage(errorTarget, "Пароль не сохранён. Проверьте требования к паролю и попробуйте снова.");
      else {
        $("auth-dialog").close();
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
  if (user && workspace) {
    const { error } = await client.from("leads").insert({ ...values, workspace_id: workspace.id });
    if (error) throw error;
  } else if (!user) {
    leads = [{ ...values, id: crypto.randomUUID(), created_at: new Date().toISOString() }, ...leads];
    writeLocal("ondo-leads", leads);
  }
  form.reset();
  $("new-dialog").close();
  resetFilters();
  await loadLeadList();
  notify("Заявка добавлена");
}

function openLead(lead) {
  selected = lead;
  $("lead-title").textContent = lead.name;
  $("lead-origin").textContent = [lead.source, formatDate(lead.created_at, lead.date)].filter(Boolean).join(" · ");
  $("lead-request").textContent = lead.request;
  $("lead-contact").textContent = lead.contact || "Не указан";
  $("lead-company").textContent = lead.company || "Не указана";
  const edit = $("lead-edit");
  const controls = edit.elements;
  for (const field of ["status", "owner", "next_step", "amount"]) controls[field].value = lead[field] ?? "";
  controls.due_at.value = localDateValue(lead.due_at);
  $("note-form").reset();
  for (const error of $("lead-dialog").querySelectorAll("[data-error]")) setMessage(error, "");
  $("lead-dialog").showModal();
  void loadEvents(lead);
}

async function loadEvents(lead) {
  const generation = ++eventsGeneration;
  let events = lead.events || [];
  if (user && workspace) {
    $("events").textContent = "Загружаем историю…";
    const { data, error } = await client.from("lead_events").select("*").eq("workspace_id", workspace.id)
      .eq("lead_id", lead.id).order("created_at", { ascending: false }).limit(50);
    if (generation !== eventsGeneration) return;
    if (error) {
      $("events").textContent = "История не загрузилась. Откройте заявку снова.";
      return;
    }
    events = data;
  }
  if (!events.length) events = [{ kind: "created", created_at: lead.created_at }];
  $("events").replaceChildren(...events.map(event => {
    const entry = document.createElement("li");
    let title = "Заявка создана";
    if (event.kind === "note") title = event.note;
    if (event.kind === "status_changed") title = "Статус изменён: " + STATUSES[event.new_status];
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
  const values = { ...fields(data, ["status", "owner", "next_step"]), ...dateAndAmount(data) };
  if (user && workspace) {
    const { data: updated, error } = await client.from("leads").update(values)
      .eq("id", lead.id).eq("workspace_id", workspace.id).select("id").single();
    if (error || !updated) throw error || new Error("Lead unavailable");
  } else if (!user) {
    const latest = leads.find(row => row.id === lead.id) || lead;
    if (latest.status !== values.status) {
      latest.events = [{ kind: "status_changed", new_status: values.status, created_at: new Date().toISOString() }, ...(latest.events || [])];
    }
    Object.assign(latest, values);
    lead.events = latest.events;
    writeLocal("ondo-leads", leads);
  }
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
  if (user && workspace) {
    const { error } = await client.rpc("add_lead_note", { p_lead_id: lead.id, p_note: note });
    if (error) throw error;
  } else if (!user) {
    const latest = leads.find(row => row.id === lead.id) || lead;
    latest.events = [{ kind: "note", note, created_at: new Date().toISOString() }, ...(latest.events || [])];
    lead.events = latest.events;
    writeLocal("ondo-leads", leads);
  }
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

function openSettings() {
  if (workspace && window.OndoWorkspace) {
    window.OndoWorkspace.open({ client, workspace, user, refresh: loadWorkspaces, notify });
  }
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
$("lead-dialog").addEventListener("close", () => {
  ++eventsGeneration;
  selected = null;
  $("lead-edit").querySelector("button[type=submit]").textContent = "Сохранить изменения";
});
$("lead-edit").addEventListener("input", () => {
  $("lead-edit").querySelector("button[type=submit]").textContent = "Сохранить изменения";
});
$("settings").onclick = $("share-form").onclick = openSettings;
$("search").oninput = $("source-filter").onchange = render;
$("export").onclick = exportLeads;
$("refresh").onclick = () => void loadLeadList();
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
  if (!client) {
    notify("Облачный кабинет пока недоступен. Демо можно открыть без входа.");
  } else if (user) {
    const { error } = await client.auth.signOut({ scope: "local" });
    if (error) notify("Не удалось выйти. Попробуйте снова.");
  } else {
    authRequested = true;
    enterAuth("login");
  }
};
$("auth-switch").onclick = () => { if (!authBusy) enterAuth(authMode === "login" ? "signup" : "login"); };
$("auth-reset").onclick = () => { if (!authBusy) enterAuth("reset"); };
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
    setTimeout(() => {
      onSession(session);
      if (event === "PASSWORD_RECOVERY") enterAuth("recovery");
      else if (event === "SIGNED_IN" && authRequested) $("auth-dialog").close();
    }, 0);
  });
}
