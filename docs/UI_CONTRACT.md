# UI overhaul contract — Cursor-style webview (port from Pointer)

Goal: make acp-chat's webview look/feel like Cursor (Pointer's chat UI is explicitly "Cursor 3.30 style").
Source of truth for design: D:\Work\pointer\web\public\chat.css, app.css, and src/{icons,popover,markdown,chat-feed,chat-composer}.ts.
The HOST protocol (src/webview/protocol.ts: HostMessage/WebviewMessage/ChatItem/WebviewState) is UNCHANGED. Do not touch src/ except reading protocol.ts/types.ts.
Only rewrite files under web/. Keep the export signatures main.ts imports (listed below).

## Theme bridge (CRITICAL — use this exact :root block at the TOP of web/styles.css)

Pointer hardcodes light/dark palettes. In a VS Code webview we must follow the editor theme.
VS Code sets body[data-vscode-theme-kind] = vscode-light | vscode-dark | vscode-high-contrast | vscode-high-contrast-light.
Rules:
- Base font/size from VS Code: --font-ui: var(--vscode-font-family,...); --font-mono: var(--vscode-editor-font-family,...); --text-base: var(--vscode-font-size,13px).
- Panel surfaces blend with the sidebar: --bg/--chrome/--sidebar: var(--vscode-sideBar-background, <pointer value>).
- Core text/links/borders bridge to VS Code with Pointer fallbacks: --fg: var(--vscode-foreground,...); --fg-muted: var(--vscode-descriptionForeground,...); --accent: var(--vscode-textLink-foreground,...); --hover: var(--vscode-list-hoverBackground,...); --border: var(--vscode-panel-border,...).
- Interior curated tokens (surface, surface-2, surface-elevated, bubble-bg, composer-bg, composer-border, send-bg, send-fg, green/red/amber families, border-medium/strong, fg-secondary/fg-faint, shadow-menu, scrollbar) KEEP Pointer's tuned light values in :root and dark values under body[data-vscode-theme-kind="vscode-dark"], body[data-vscode-theme-kind="vscode-high-contrast"]. Light also applies to vscode-high-contrast-light.
- Sizes/radius/motion/topbar-height/chat-max-width: copy Pointer app.css fixed values verbatim.
- After the bridge block, append Pointer chat.css VERBATIM (all .chat-* classes), then the needed app.css base classes VERBATIM: .icon, .icon svg, .icon-btn(+hover/active/disabled), .btn(+sm/primary/accent/danger-solid/hover/disabled), .floating-menu, .menu-list/.menu-label/.menu-item(+hover/active/disabled/danger)/.menu-item-label/.menu-item-sub/.menu-item-check/.menu-sep/.menu-note, .confirm-dialog-* (overlay/card/title/message/input/actions). Also html,body{height:100%;margin:0} *,*::before,*::after{box-sizing:border-box} [hidden]{display:none!important} button{font-family:inherit} :focus-visible{outline:2px solid var(--accent);outline-offset:1px}.
- Then acp-chat layout (see below). DO NOT keep the old .tab/.bubble/.item plain styles — replace with Pointer classes.

## Layout (main.ts builds this DOM; styles.css must style it)

#app (flex column, height 100%, overflow hidden, background var(--bg), color var(--fg), font var(--font-ui), font-size var(--text-base))
  header.chat-header
    div.chat-tabs (horizontal scroll, flex 1)  <- tabs.ts renders .chat-tab buttons here
    div.chat-header-actions  <- "+" new chat icon-btn (icon plus)
  div.chat-scroller (flex 1, overflow-y auto, position relative)
    div.chat-transcript (max-width var(--chat-max-width), margin 0 auto, padding 16px 18px 28px, flex column gap 12px)  <- chat.ts renders items here
    button.chat-jump (hidden by default; icon arrowDown; absolute bottom-right)  <- jump to bottom
  div.chat-composer  <- composer.ts renders here

Empty state: chat.ts renders .chat-empty-hero (icon brand .chat-empty-logo, p.chat-empty-title "Чем помочь?", p.chat-empty-sub "Опишите задачу ниже — новый чат создастся автоматически.") when items empty.

## Module exports (main.ts imports these — keep signatures)

### web/icons.ts — PORT VERBATIM from Pointer src/icons.ts
Export: IconName type, icon(name, className?): HTMLSpanElement, setIcon(target,name), hydrateIcons(root?). Copy the whole ICONS map verbatim (brand, plus, close, search, folder, file, fileCode, chat, terminal, diff, chevronRight, chevronDown, arrowUp, arrowDown, stop, copy, check, ellipsis, paperclip, plan, todo, warning, settings, edit, openFile, refresh, code, eye, etc.). No vscode imports.

### web/markdown.ts — adapt Pointer renderer to bundled marked
import { marked } from "marked"; import DOMPurify from "dompurify".
Export renderMarkdown(text: string): string — use marked.parse(text,{async:false,gfm:true,breaks:false}) with a custom renderer reproducing Pointer's: code -> .codeblock wrapper with .codeblock-head (.codeblock-lang + button.codeblock-copy "Копировать") and <pre><code>; link -> safeUrl(http/https/mailto) target=_blank rel; image -> safeUrl(http/https); html -> escaped. Then DOMPurify.sanitize(html,{USE_PROFILES:{html:true}}). (Pointer loads marked from a URL — we bundle it, so call marked directly.)
Export hookLinks(container, actions:{openFile(path,line?),openUrl(url),copy?(text)}): delegated click — .codeblock-copy copies nearest pre code text via actions.copy; <a> http(s)/mailto -> openUrl; otherwise parse file href (strip file://, leading / before drive letter, decodeURIComponent, trailing #L<n> or :<n> -> line) -> openFile. Keep parseFileHref logic from current web/markdown.ts. WeakSet guard so hooking twice is safe.

### web/popover.ts — PORT VERBATIM from Pointer src/popover.ts
Export: MenuItem type, closeFloatingMenu(), positionFloating(el,anchor,prefer?,align?), openPopover(content,anchor,options?):()=>void, openMenu(items,anchor,options?), confirmDialog(options):Promise<boolean>, promptDialog(options):Promise<string|null>. Change import to "./icons" (no .js). No vscode imports. Uses .floating-menu/.menu-* classes (in styles.css).

### web/tabs.ts — Cursor chat-tab style
Export renderTabs(container: HTMLElement, tabs: TabInfo[], activeId: string|null, actions: TabsActions): void.
TabsActions = { newTab(); selectTab(id); closeTab(id); renameTab(id,title) }.
container is .chat-tabs. For each tab render button.chat-tab(.active if active): span.chat-status-dot[data-status=status] (running pulses via CSS), span.chat-title (ellipsis), button.icon-btn.tab-close (icon close; stopPropagation->closeTab). Click->selectTab. Dblclick->inline rename input (reuse current startRename logic, class .chat-title input or .rename-input styled). The "+" new button lives in .chat-header-actions (main.ts creates it) — tabs.ts only renders tabs into .chat-tabs. Keep rename behavior.

### web/chat.ts — feed rewrite to ChatItem protocol with Pointer classes
Export interface UiActions (SAME fields as current: send,cancel,newTab,closeTab,selectTab,renameTab,answerQuestion,setModel,setConfig,openFile,openDiff,openUrl,removeContext,addContextRequest,draft,reconnect,copy).
Export renderList(container, items: ChatItem[], actions), appendItem(container,item,actions), updateItem(container,item,appendText?), removeItem(container,id).
container is .chat-transcript. Map ChatItem -> Pointer DOM:
- user -> div.chat-human > div.chat-human-bubble > div.chat-human-text (textContent) + button.icon-btn.chat-human-copy (icon copy, hover-visible, actions.copy). Context chips below as .chat-human-meta with .chat-badge per context label.
- assistant -> div.chat-assistant > div.chat-md (renderMarkdown). Add div.chat-turn-actions with copy icon-btn (actions.copy of text), hover-visible.
- thought -> details.chat-thought > summary (icon chevronRight .thought-chevron + span label "Размышления"; add .shimmer class + text "Размышляю…" while streaming) + div.chat-md (renderMarkdown). Streamed appendText updates the .chat-md.
- tool -> div.chat-tool with variant classes: .chat-tool-compact for kind read/search/think/fetch (compact line), .chat-tool-edit for edit/delete/move (green), .chat-tool-shell for execute. Structure: div.chat-tool-head-row > button.chat-tool-head (icon: compact->chevronRight .chat-tool-chevron, else toolIcon by kind) + span.chat-tool-name (verb) + span.chat-tool-summary (mono ellipsis: first location path or title); button.icon-btn.chat-tool-open (icon openFile, hidden if no location, click->openFile(path,line)); span.chat-tool-state (running->span.chat-tool-dot pulse, error->icon warning, done->icon check). div.chat-tool-body (hidden unless open) > pre.chat-tool-args (rawInput) + pre.chat-tool-out (rawOutput + text content). Diff content -> a row with .diff-path + button "Открыть diff" -> openDiff. Locations -> clickable .file-link rows -> openFile. Head click toggles body (data-open true/false, persist open cards in a Set keyed by item.id). tool_call_update patches status/name/summary/output via updateItem.
- plan -> div.chat-tool (or .chat-plan) with checklist: each entry .plan-entry.<status> with icon (todo/check) + text. Title "План".
- question -> div.chat-question card (style like .chat-tool with focus border): .question-head title + (resolved badge "Отвечено"), .question-message, fields (text/select/multiselect/boolean/number) reuse current createField logic but Pointer-styled (.field/.field-label/.field-option), buttons .btn.btn-primary "Отправить"/"Принять" (plan) and .btn "Отклонить"/"Отклонить план". buildAnswer same as current (content map; cursor optionId; plan accept). On answer -> actions.answerQuestion + mark resolved (disable). Keep collectValues/createField behavior.
- notice -> div.chat-notice[data-kind=error|info] > icon (warning if error else chat) + span.chat-notice-text.
Streaming: updateItem with appendText for assistant/thought appends to the .chat-md text and re-renders markdown throttled (requestAnimationFrame or 100ms trailing). Use a markdown token to avoid stale renders. Keep stick-to-bottom handled by main.ts (chat.ts just renders).
toolIcon(kind): read->file, edit->edit, delete->trash, move->openFile, search->search, execute->terminal, think->chat, fetch->code, other->ellipsis. toolVerb(kind,running): Russian verbs like Pointer (Читаю/Прочитан, Ищу/Поиск, Правлю/Изменён, Выполняю/Выполнено, etc.).

### web/composer.ts — Cursor chat-box style
Export renderComposer(container: HTMLElement, state: WebviewState, actions: UiActions): void. container is .chat-composer.
Build: div.chat-box > textarea.chat-input (rows 1, auto-grow max 180px, placeholder "Опишите задачу…", Enter->send / Shift+Enter newline, input->debounced actions.draft) + div.chat-toolbar > div.chat-toolbar-left (context add icon-btns: paperclip->addContextRequest file, code->selection, warning->problem; model-btn button.model-btn with .model-btn-name + chevronDown opening a model picker popover; config pickers as mode-pill buttons opening openMenu) + div.chat-toolbar-right (button.chat-send circular: idle->icon arrowUp data-state idle disabled when empty; running->icon stop data-state stop -> actions.cancel). Context chips render above textarea as .chat-human-meta/.chat-badge with remove (actions.removeContext). Error status -> a Reconnect .btn (actions.reconnect).
Model picker: if state.models.length>0 use openPopover with .model-picker (search input .model-picker-search + list .model-picker-list of .menu-item, active check on currentModelId, filter by search, select->actions.setModel). Else if configOptions has category model use openMenu of those options -> actions.setConfig. Other configOptions (non-model) -> mode-pill button showing name:currentValue, openMenu of options -> actions.setConfig. Keep draft persistence on chat switch (flush old draft) like current composer.
Use icons + popover. No vscode imports.

## main.ts (provided by orchestrator — do not rewrite; it imports the above)
It builds the layout, routes HostMessage, owns stickToBottom + ResizeObserver + jump button, calls renderTabs/renderList/appendItem/updateItem/removeItem/renderComposer. UiActions posts WebviewMessage. copy -> post {type:"copy"}.

## Verification
Orchestrator builds a standalone harness HTML (mock acquireVsCodeApi + --vscode-* light tokens + sample ChatItems) and screenshots it. Workers: ensure tsc strict passes for your files; no vscode imports; keep exports exact.
