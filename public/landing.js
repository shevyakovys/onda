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

function setupNavigation() {
  const header = document.querySelector(".site-header");
  const nav = document.getElementById("site-navigation");
  const mobileToggle = document.getElementById("mobile-nav-toggle");
  const mobile = window.matchMedia("(max-width: 860px)");
  const groups = Array.from(nav.querySelectorAll(".nav-trigger"), trigger => ({
    trigger,
    panel: document.getElementById(trigger.getAttribute("aria-controls"))
  }));
  let openGroup = null;
  let openedByHover = false;
  let closeTimer;

  function closeGroup() {
    clearTimeout(closeTimer);
    if (!openGroup) return;
    openGroup.trigger.setAttribute("aria-expanded", "false");
    openGroup.panel.hidden = true;
    openGroup = null;
    openedByHover = false;
  }

  function showGroup(group, hover = false) {
    clearTimeout(closeTimer);
    if (openGroup !== group) {
      closeGroup();
      openGroup = group;
      group.trigger.setAttribute("aria-expanded", "true");
      group.panel.hidden = false;
    }
    openedByHover = hover;
  }

  function setMobileMenu(open) {
    nav.dataset.mobileOpen = String(open);
    mobileToggle.setAttribute("aria-expanded", String(open));
    mobileToggle.setAttribute("aria-label", open ? "Закрыть меню" : "Открыть меню");
    if (!open) closeGroup();
  }

  for (const [index, group] of groups.entries()) {
    group.trigger.addEventListener("pointerenter", event => {
      if (mobile.matches || event.pointerType !== "mouse" || openGroup === group ||
        openGroup?.panel.contains(document.activeElement)) return;
      showGroup(group, true);
    });
    group.trigger.addEventListener("click", () => {
      if (openGroup === group && !openedByHover) closeGroup();
      else showGroup(group);
    });
    group.trigger.addEventListener("keydown", event => {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        showGroup(group);
        group.panel.querySelector("a").focus();
      } else if (!mobile.matches && (event.key === "ArrowLeft" || event.key === "ArrowRight")) {
        event.preventDefault();
        closeGroup();
        const step = event.key === "ArrowRight" ? 1 : -1;
        groups[(index + step + groups.length) % groups.length].trigger.focus();
      }
    });
  }

  mobileToggle.addEventListener("click", () => setMobileMenu(nav.dataset.mobileOpen !== "true"));
  mobile.addEventListener("change", () => setMobileMenu(false));
  header.addEventListener("pointerenter", () => clearTimeout(closeTimer));
  header.addEventListener("pointerleave", () => {
    if (openedByHover && !openGroup?.panel.contains(document.activeElement)) {
      closeTimer = setTimeout(closeGroup, 150);
    }
  });
  header.addEventListener("focusout", event => {
    if (event.relatedTarget && !header.contains(event.relatedTarget)) setMobileMenu(false);
  });
  header.addEventListener("click", event => {
    if (event.target.closest("a")) setMobileMenu(false);
  });
  document.addEventListener("pointerdown", event => {
    if (!header.contains(event.target)) setMobileMenu(false);
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    if (openGroup) {
      const { trigger } = openGroup;
      const restoreFocus = header.contains(document.activeElement);
      closeGroup();
      if (restoreFocus) trigger.focus();
      event.preventDefault();
    } else if (nav.dataset.mobileOpen === "true") {
      setMobileMenu(false);
      mobileToggle.focus();
      event.preventDefault();
    }
  });
}

setupNavigation();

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
      { key: "urgency", label: "Как скоро нужна помощь?", sample: "В ближайшие дни", required: true,
        choices: ["Сегодня", "В ближайшие дни", "На следующей неделе"] }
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
    const field = document.createElement(question.choices ? "select" : "input");
    if (question.choices) {
      for (const choice of question.choices) {
        const option = document.createElement("option");
        option.value = choice;
        option.textContent = choice;
        field.append(option);
      }
    } else {
      field.type = "text";
      field.maxLength = 180;
    }
    if (question.key) field.name = question.key;
    field.value = question.sample;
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
  const fields = Array.from(questions.querySelectorAll("input, select"));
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
  const urgent = activeTopic === "support" && fields.some(field => field.name === "urgency" && field.value === "Сегодня");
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
