// Chat tab bar rendering (Cursor-style tabs).

import type { TabInfo } from "../src/webview/protocol";
import { icon } from "./icons";

export interface TabsActions {
  newTab(): void;
  selectTab(chatId: string): void;
  closeTab(chatId: string): void;
  renameTab(chatId: string, title: string): void;
}

export function renderTabs(
  container: HTMLElement,
  tabs: TabInfo[],
  activeId: string | null,
  actions: TabsActions,
): void {
  container.replaceChildren();
  container.setAttribute("role", "tablist");

  for (const tab of tabs) {
    const active = tab.id === activeId;
    const el = document.createElement("div");
    el.className = active ? "chat-tab active" : "chat-tab";
    el.dataset.id = tab.id;
    el.dataset.status = tab.status;
    el.title = tab.title;
    el.tabIndex = 0;
    el.setAttribute("role", "tab");
    el.setAttribute("aria-selected", String(active));
    el.addEventListener("click", () => actions.selectTab(tab.id));
    el.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        actions.selectTab(tab.id);
      }
    });

    if (tab.status === "starting") {
      const spin = document.createElement("span");
      spin.className = "chat-spinner";
      spin.title = statusLabel(tab.status);
      el.append(spin);
    } else if (tab.status === "running") {
      const dot = document.createElement("span");
      dot.className = "chat-status-dot";
      dot.dataset.status = "running";
      dot.title = statusLabel(tab.status);
      el.append(dot);
    } else if (tab.status === "error") {
      const dot = document.createElement("span");
      dot.className = "chat-status-dot";
      dot.dataset.status = "error";
      dot.title = statusLabel(tab.status);
      el.append(dot);
    } else {
      const mark = icon("sparkle", "chat-tab-icon");
      mark.title = statusLabel(tab.status);
      el.append(mark);
    }

    const title = document.createElement("span");
    title.className = "chat-title";
    title.textContent = tab.title;
    title.title = tab.title;
    el.append(title);

    const close = document.createElement("button");
    close.type = "button";
    close.className = "icon-btn tab-close";
    close.title = "Закрыть";
    close.setAttribute("aria-label", "Закрыть");
    close.append(icon("close"));
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      actions.closeTab(tab.id);
    });
    close.addEventListener("keydown", (event) => {
      event.stopPropagation();
    });
    el.append(close);

    el.addEventListener("dblclick", (event) => {
      event.preventDefault();
      startRename(el, title, tab, actions);
    });

    container.append(el);
  }
}

function statusLabel(status: TabInfo["status"]): string {
  switch (status) {
    case "running":
      return "Выполняется";
    case "starting":
      return "Подключение…";
    case "error":
      return "Ошибка";
    default:
      return "Готово";
  }
}

function startRename(
  tabEl: HTMLElement,
  titleEl: HTMLElement,
  tab: TabInfo,
  actions: TabsActions,
): void {
  if (tabEl.querySelector("input.rename-input") !== null) return;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "chat-title rename-input";
  input.value = tab.title;
  input.size = Math.max(8, Math.min(24, tab.title.length));
  titleEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const finish = (commit: boolean): void => {
    if (done) return;
    done = true;
    const value = input.value.trim();
    input.replaceWith(titleEl);
    if (commit && value.length > 0 && value !== tab.title) actions.renameTab(tab.id, value);
  };

  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      finish(true);
    } else if (event.key === "Escape") {
      event.preventDefault();
      finish(false);
    }
  });
  input.addEventListener("click", (event) => event.stopPropagation());
  input.addEventListener("dblclick", (event) => event.stopPropagation());
  input.addEventListener("blur", () => finish(true));
}
