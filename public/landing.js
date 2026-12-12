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
  estimate: {
    topic: "Запросить смету",
    questions: [
      { label: "Что нужно рассчитать?", sample: "Монтаж оборудования в двух филиалах", required: true },
      { label: "Когда планируете начать?", sample: "В следующем месяце" }
    ],
    rule: "Расчёт стоимости",
    owner: "Отдел расчётов",
    status: "В работе",
    due: "Через 4 часа",
    step: "Подготовить смету",
    confirmation: "Спасибо! Мы получили параметры проекта и начнём расчёт."
  },
  support: {
    topic: "Нужна поддержка",
    questions: [
      { label: "Что перестало работать?", sample: "Касса не печатает чеки", required: true },
      { label: "Как скоро нужна помощь?", sample: "На этой неделе", required: true }
    ],
    rule: "Запрос поддержки",
    owner: "Техническая поддержка",
    status: "В работе",
    due: "Через 4 часа",
    step: "Уточнить обстоятельства проблемы",
    confirmation: "Запрос передан команде поддержки. Мы свяжемся с вами для уточнения."
  }
};

const demoForm = document.getElementById("demo-form");
const questions = document.getElementById("demo-questions");
const formError = document.getElementById("demo-form-error");
const tip = document.getElementById("demo-tip");
const message = document.getElementById("demo-match");
const result = document.getElementById("demo-result");
const answerSection = document.getElementById("demo-answer-section");
const resultAnswers = document.getElementById("demo-answers");
const confirmation = document.getElementById("demo-confirmation");
const confirmationText = document.getElementById("demo-confirmation-text");
const resultFields = {
  topic: document.getElementById("demo-category"),
  owner: document.getElementById("demo-owner"),
  status: document.getElementById("demo-status"),
  due: document.getElementById("demo-due"),
  step: document.getElementById("demo-step")
};
const ruleRows = document.querySelectorAll("[data-demo-rule]");
const topics = document.querySelectorAll("[name=demo-topic]");
let activeTopic;

function clearResult() {
  if (!result.hidden) message.textContent = "Отправьте пример, чтобы увидеть результат.";
  result.hidden = true;
  answerSection.hidden = true;
  confirmation.hidden = true;
  for (const row of ruleRows) row.classList.remove("rule-match");
}

function clearError() {
  formError.hidden = true;
  formError.textContent = "";
}

function showTopic(topic) {
  activeTopic = topic;
  tip.hidden = topic !== "support";
  questions.replaceChildren(...scenarios[topic].questions.map(question => {
    const label = document.createElement("label");
    const field = document.createElement("input");
    field.type = "text";
    field.value = question.sample;
    field.maxLength = 180;
    field.required = Boolean(question.required);
    label.textContent = question.label + (question.required ? "" : " (необязательно)");
    label.append(field);
    return label;
  }));
  clearError();
  clearResult();
}

for (const topic of topics) {
  topic.addEventListener("change", () => { if (topic.checked) showTopic(topic.value); });
  if (topic.checked) showTopic(topic.value);
}

questions.addEventListener("input", event => {
  event.target.removeAttribute("aria-invalid");
  clearError();
  clearResult();
});

demoForm.addEventListener("submit", event => {
  event.preventDefault();
  const scenario = scenarios[activeTopic];
  const fields = Array.from(questions.querySelectorAll("input"));
  const answers = fields.map(field => field.value.trim());
  const blank = fields.find((field, index) => field.required && !answers[index]);
  if (blank) {
    formError.textContent = "Укажите ответ на обязательный вопрос.";
    formError.hidden = false;
    blank.setAttribute("aria-invalid", "true");
    blank.focus();
    return;
  }

  resultAnswers.replaceChildren(...scenario.questions.flatMap((question, index) => {
    if (!answers[index]) return [];
    const row = document.createElement("div");
    const title = document.createElement("dt");
    const content = document.createElement("dd");
    title.textContent = question.label;
    content.textContent = answers[index];
    row.append(title, content);
    return [row];
  }));
  const urgent = activeTopic === "support" && answers.some(answer => answer.toLocaleLowerCase("ru-RU").includes("сегодня"));
  const route = urgent ? {
    ...scenario, rule: "Срочная поддержка", owner: "Дежурный поддержки", due: "Через 1 час", step: "Начать диагностику"
  } : scenario;
  const selectedRule = urgent ? "urgent" : activeTopic;
  for (const row of ruleRows) row.classList.toggle("rule-match", row.dataset.demoRule === selectedRule);
  for (const [field, output] of Object.entries(resultFields)) output.textContent = route[field];
  confirmationText.textContent = scenario.confirmation;
  result.hidden = false;
  answerSection.hidden = false;
  confirmation.hidden = false;
  message.textContent = `Сработало правило «${route.rule}»`;
});

const templateOptions = document.getElementById("template-options");
const templateChoices = templateOptions.querySelectorAll("input");
const templateScenes = document.querySelectorAll("[data-template]");

function showTemplate(template) {
  for (const input of templateChoices) input.checked = input.value === template;
  for (const scene of templateScenes) scene.hidden = scene.dataset.template !== template;
}

function showTemplateFromHash() {
  const matching = Array.from(templateScenes).find(scene => `#${scene.id}` === location.hash);
  if (matching) showTemplate(matching.dataset.template);
}

showTemplate("services");
showTemplateFromHash();
templateOptions.hidden = false;
for (const choice of templateChoices) {
  choice.addEventListener("change", () => { if (choice.checked) showTemplate(choice.value); });
}
for (const link of document.querySelectorAll("[data-show-template]")) {
  link.addEventListener("click", () => showTemplate(link.dataset.showTemplate));
}
window.addEventListener("hashchange", showTemplateFromHash);
