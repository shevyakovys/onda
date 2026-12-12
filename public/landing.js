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

const tabs = Array.from(document.querySelectorAll("#walkthrough-tabs [role=tab]"));

function activate(tab, focus = false) {
  for (const candidate of tabs) {
    const active = candidate === tab;
    candidate.setAttribute("aria-selected", String(active));
    candidate.tabIndex = active ? 0 : -1;
    document.getElementById(candidate.getAttribute("aria-controls")).hidden = !active;
  }
  if (focus) tab.focus();
}

for (const [index, tab] of tabs.entries()) {
  tab.addEventListener("click", () => activate(tab));
  tab.addEventListener("keydown", event => {
    const direction = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    let next;
    if (direction) next = (index + direction + tabs.length) % tabs.length;
    else if (event.key === "Home") next = 0;
    else if (event.key === "End") next = tabs.length - 1;
    else return;
    event.preventDefault();
    activate(tabs[next], true);
  });
}
