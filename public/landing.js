"use strict";

const callbackHash = new URLSearchParams(location.hash.slice(1));
const callbackQuery = new URLSearchParams(location.search);
const authReturn = ["access_token", "error", "error_code"].some(key => callbackHash.has(key)) ||
  callbackQuery.has("code") || callbackQuery.has("error");

if (authReturn) {
  const cabin = new URL("app.html", location.href);
  cabin.search = location.search;
  cabin.hash = location.hash;
  location.replace(cabin);
}

const scenarios = {
  estimate: { source: "Сайт", request: "Нужна смета на работы для двух филиалов." },
  urgent: { source: "Телефон", request: "Срочно нужна помощь, оборудование перестало работать." },
  email: { source: "Почта", request: "Добрый день! Пришлите, пожалуйста, условия обслуживания." }
};

const rules = [
  { key: "urgent", name: "Срочное обращение", phrase: "срочн", owner: "Дежурный специалист", status: "В работе", due: "Через 1 час", step: "Связаться с клиентом" },
  { key: "estimate", name: "Расчёт с сайта", source: "Сайт", phrase: "смет", owner: "Елена Смирнова", status: "В работе", due: "Через 4 часа", step: "Подготовить смету" },
  { key: "email", name: "Обработка писем", source: "Почта", owner: "Менеджер продаж", status: "Новая", due: "Через 8 часов", step: "Уточнить детали запроса" }
];

const demoForm = document.getElementById("demo-form");
const sourceInput = document.getElementById("demo-source");
const requestInput = document.getElementById("demo-request");
const message = document.getElementById("demo-match");
const resultFields = {
  owner: document.getElementById("demo-owner"),
  status: document.getElementById("demo-status"),
  due: document.getElementById("demo-due"),
  step: document.getElementById("demo-step")
};
const ruleRows = document.querySelectorAll("[data-demo-rule]");
const presets = document.querySelectorAll("[name=demo-preset]");

function renderResult(rule, status, fallbackStatus = "—") {
  for (const row of ruleRows) row.classList.toggle("rule-match", row.dataset.demoRule === rule?.key);
  message.textContent = status;
  message.classList.toggle("no-match", !rule);
  for (const [field, output] of Object.entries(resultFields)) {
    output.textContent = rule?.[field] ?? (field === "status" ? fallbackStatus : "—");
  }
}

function showResult() {
  const request = requestInput.value.trim().toLocaleLowerCase("ru");
  const rule = rules.find(candidate => (!candidate.source || candidate.source === sourceInput.value) &&
    (!candidate.phrase || request.includes(candidate.phrase)));
  renderResult(rule, rule ? `Сработало правило «${rule.name}»` : "Правила не подошли. Заявка попадёт в очередь.", "Новая");
}

for (const preset of presets) {
  preset.addEventListener("change", () => {
    if (!preset.checked) return;
    const scenario = scenarios[preset.value];
    sourceInput.value = scenario.source;
    requestInput.value = scenario.request;
    showResult();
  });
}

demoForm.addEventListener("input", () => {
  for (const preset of presets) preset.checked = false;
  if (message.textContent !== "Проверьте изменённую заявку.") renderResult(null, "Проверьте изменённую заявку.");
});

demoForm.addEventListener("submit", event => {
  event.preventDefault();
  if (requestInput.value.trim()) showResult();
  else renderResult(null, "Введите текст обращения.");
});
