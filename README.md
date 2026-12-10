# ACP Chat

Универсальный клиент ACP-агентов для сайдбара VS Code. Рабочее название папки и проекта — `acp-chat`.

## Зачем

Нужен локальный клиент для любых ACP-агентов (OpenCode, Cursor CLI и другие), который:

- запускает ACP-сервер произвольной командой;
- одинаково работает с локальным, Docker- и удалённым агентом;
- живёт в сайдбаре VS Code, а не в отдельной браузерной вкладке;
- даёт вкладки с отдельными чатами;
- максимально использует возможности редактора: выделение, файлы, проблемы, диффы, ссылки.

Расширение — самостоятельный TypeScript-клиент. Rust-демон Pointer и браузерный UI в этой цепочке не участвуют.

Публикация в VS Code Marketplace — цель проекта. Поэтому расширение строится только на стабильных API VS Code: без proposed API и без native-модулей. Это ограничение архитектуры с самого начала, а не задача «на потом».

## Установка

Сейчас — через VSIX:

```bash
npm run package
code --install-extension acp-chat-0.1.0.vsix
```

`npm run package` вызывает `vsce package --no-dependencies`. Runtime-зависимостей нет: `marked` и `DOMPurify` собраны в webview-бандл. Публикация в Marketplace — следующий шаг после стабилизации v1.

## Границы v1

Входит:

- view container в Activity Bar и webview-панель чата в сайдбаре;
- внутренние вкладки, каждая — отдельный чат и отдельная ACP-сессия;
- запуск ACP через настраиваемую команду (`command`, `args`, `cwd`, `env`);
- локальный запуск, Docker через wrapper-скрипт, VS Code Remote-SSH/Dev Container;
- stdio JSON-RPC 2.0: `initialize`, `session/new`, `session/load`, `session/prompt`, `_session/steering`, `session/cancel`;
- стандартный ACP v1: `session/update`, `session/request_permission`, `plan`, `configOptions`, `authenticate`;
- стандартный `elicitation/create` в режимах `form` и `url` — вопросы агента прямо в чате;
- стриминг текста, thinking, tool calls, tool output и плана;
- опциональный Cursor-слой: `cursor/ask_question`, `cursor/create_plan`, `cursor/update_todos`, `_meta.parameterizedModelPicker`; он нужен только Cursor и не является ядром клиента;
- config options и выбор модели, если агент их отдаёт;
- auth через ACP `authenticate`, terminal-методы и кнопку «Open Login Terminal»;
- сохранение истории чатов и открытых вкладок между перезагрузками;
- цитирование выделения, добавление файла/папки, добавление проблемы;
- открытие файлов и диффов из tool calls;
- status bar, команды, keybindings, контекстные меню;
- публикация в Marketplace как цель релиза: стабильные API, отсутствие native-модулей и proposed API.

Не входит:

- собственные провайдеры OpenAI/OpenCode и нативный цикл инструментов;
- MCP-реестр Pointer: агент использует свои MCP/rules/skills;
- очередь сообщений, субагенты, ревизии файлов и откат;
- управление жизненным циклом Docker-контейнера (поднять/остановить) — в v1 команда или wrapper задаются вручную;
- браузерный UI, локальный HTTP-сервер, демон, токены, SQLite;
- встроенный терминал и зеркалирование терминала агента;
- синхронизация файлов между локальным редактором и чистым SSH-сервером без общего mount;
- изображения и вложения в промпте (после v1);
- drag-and-drop файлов в webview (после v1);
- несколько агентов в одной вкладке.

## Сценарии

### OpenCode локально

Основной сценарий для универсального клиента:

```json
{
  "acpChat.command": "opencode",
  "acpChat.args": ["acp"],
  "acpChat.cwd": "${workspaceFolder}"
}
```

`cwd` должен быть абсолютным. `${workspaceFolder}` раскрывается в абсолютный путь; если после раскрытия путь относительный, расширение покажет ошибку в чате и не запустит процесс.

Авторизация OpenCode приходит как terminal-метод `opencode-login`. Расширение показывает notice «Login required» и кнопку «Open Login Terminal»; по ней открывается терминал и выполняется команда с добавленным `--login`. После логина нужно нажать Reconnect. Автоматических retry-циклов нет.

Один процесс OpenCode умеет обслуживать несколько ACP-сессий, но v1 сознательно держит один процесс на вкладку: так проще жизненный цикл, cancel и восстановление. Это ограничение клиента, а не агента.

### Cursor CLI в Docker через wrapper

`docker exec` требует уже поднятого контейнера, а v1 не управляет жизненным циклом Docker. Поэтому используется wrapper-скрипт, который сам делает `docker run --rm -i`: stdin/stdout остаются подключены к ACP, контейнер удаляется после выхода.

```json
{
  "acpChat.command": "C:\\tools\\cursor-agent.cmd",
  "acpChat.args": ["acp"],
  "acpChat.cwd": "${workspaceFolder}",
  "acpChat.agentCwd": "/workspace",
  "acpChat.pathMap": [
    { "from": "/workspace", "to": "${workspaceFolder}" }
  ]
}
```

Wrapper запускает `docker run --rm -i`, монтирует workspace в `/workspace`, монтирует том с конфигом агента (чтобы логин переживал перезапуск) и выставляет `NO_OPEN_BROWSER=1`, чтобы агент не пытался открыть браузер внутри контейнера. Аргументы из `acpChat.args` пробрасываются в контейнер. На POSIX используется `.sh`-обёртка с тем же `docker run`.

`agentCwd` — это путь агента, а не процесса: `session/new.cwd` должен быть `/workspace`. `pathMap` переводит пути из tool calls обратно в workspace редактора. Для Cursor это важно: rules/subagents читаются из cwd процесса, поэтому контейнер запускается с `-w /workspace`.

На Windows обёртка — `.cmd` или `.bat`. Только для таких команд транспорт использует `shell: true`; это единственное исключение, остальные команды запускаются с `shell: false`.

#### Доступ из контейнера к хостовому Git Bash (`hostBash`)

Чтобы контейнерный агент мог запускать инструменты, установленные на хосте Windows (`cargo`, `node`, `dotnet`, `git` и т.д.), не запуская сам CLI нативно, можно включить в профиле агента `"hostBash": true`:

```json
{
  "id": "cursor",
  "name": "Cursor CLI",
  "command": "C:\\tools\\cursor-agent.cmd",
  "args": ["acp"],
  "cwd": "${workspaceFolder}",
  "agentCwd": "/workspace",
  "pathMap": [{ "from": "/workspace", "to": "${workspaceFolder}" }],
  "hostBash": true
}
```

При старте чата расширение поднимает локальный HTTP MCP-сервер на `127.0.0.1:<случайный порт>` с одноразовым Bearer-токеном и передаёт его агенту в `session/new` (`mcpServers`, инструмент `host_bash`). Команды выполняются на хосте прямым запуском `bash.exe -c` от процесса VS Code — без `.ps1`-обёрток, `powershell.exe` и `reg.exe`. Пути из `pathMap` (`/workspace/...`) переводятся в локальный путь workspace.

Контейнер должен видеть `host.docker.internal` (обычная сеть Docker `bridge`; если нужен VPN-прокси, передавайте его через `HTTPS_PROXY=http://host.docker.internal:8888` и `NO_PROXY=localhost,127.0.0.1,host.docker.internal`, а не `--network container:proxy-vpn`, чей файрвол блокирует доступ к хосту). При необходимости путь к `bash.exe`, адрес хоста и таймаут переопределяются через `acpChat.hostBash.*`.

### Cursor CLI нативно на Windows (без PowerShell)

Контейнер не видит инструменты хоста. Нативный Cursor CLI их видит, но по умолчанию запускает каждую команду через временный `ps-script-*.ps1` с `-ExecutionPolicy Bypass`, а штатный лаунчер и автообновление тоже идут через PowerShell. Корпоративные антивирусы на это реагируют.

Если в окружении CLI задан `MSYSTEM`, команды выполняет Git Bash (`bash.exe -c`), без `.ps1`. Обёртка запускает `node.exe index.js` из каталога установленной версии напрямую:

```bat
set "MSYSTEM=MINGW64"
set "EXEPATH=C:\Program Files\Git"   :: корень Git for Windows, если он не в стандартном месте
set "CURSOR_MDM_SIGN_IN_POLICY_JSON={}"
"%LOCALAPPDATA%\cursor-agent\versions\<версия>\node.exe" "%LOCALAPPDATA%\cursor-agent\versions\<версия>\index.js" --disable-auto-update %*
```

```json
{ "id": "cursor-native", "name": "Cursor CLI (native)", "command": "C:\\tools\\cursor-agent-native.cmd", "args": ["acp"], "cwd": "${workspaceFolder}" }
```

`--disable-auto-update` отключает автообновление (`powershell … | iex`); CLI обновляется вручную. Прокси — через `HTTPS_PROXY` (только HTTP).

`CURSOR_MDM_SIGN_IN_POLICY_JSON` задаёт MDM-политику входа явно. Без неё CLI читает политику из реестра через `reg.exe query` (`HKLM\SOFTWARE\Policies\Cursor\…`), и антивирусы с поведенческим контролем блокируют это как «запуск редактора реестра из скрипта JScript». `{}` — политики нет; если организация действительно задаёт политику входа Cursor, перенесите её значения в этот JSON.

### VS Code Remote-SSH / Dev Container

Расширение установлено и запущено на удалённой машине или в контейнере. ACP-команда локальна для этой среды (например, `opencode`), маппинг путей не нужен. `cwd` — абсолютный путь на remote.

### Чистый SSH из локального редактора

Команда `ssh ... agent acp` технически работает, но файлы находятся на remote, а редактор — локальный. Чат и tool output будут, ссылки на файлы и диффы — ограниченно. Этот режим не обещается как полноценный: для него нужен общий mount или VS Code Remote.

## UI

### Почему свой webview

Нативные chat API VS Code не подходят: публичная часть либо помечена deprecated, либо доступна только как proposed. Расширение с proposed API нельзя опубликовать в Marketplace, и оно ломается при обновлении VS Code. Поэтому UI — собственный webview на стабильных `WebviewView`, `postMessage` и CSP. Плата за это — ленту сообщений рисуем сами; взамен получаем предсказуемость, переносимость и путь в Marketplace.

### Контейнер и панель

- Отдельный view container в Activity Bar с иконкой чата.
- Внутри — `WebviewView` «ACP Chat».
- Сверху — внутренний таб-бар: название чата, статус (`idle` / `running` / `error`), кнопка закрытия, кнопка «+».
- В сайдбаре нет нативных вкладок, поэтому таб-бар внутренний, как в Cline/Kilo.
- При многих вкладках — горизонтальная прокрутка.
- Пользователь может перетащить view во вторичный сайдбар.
- Имя ACP-агента активного чата — в нативной шапке view («ACP Chat: Cursor CLI»); там же кнопка переключения агента, если их настроено несколько.
- Цвета берутся из темы VS Code: акцент — `button.background`, фокус — `focusBorder`, вкладки — `tab.*`.

### Вкладка чата

- Лента сообщений: `user`, `assistant`, thinking, tool calls, notices, errors, plan, questions.
- Markdown стримится в реальном времени: `marked` + `DOMPurify`, у блоков кода есть кнопка Copy. Рендер стрима адаптивно троттлится, сообщения хоста батчатся раз в кадр.
- Разрешённый inline HTML модели (`kbd`, `details`, `mark`, таблицы…) рендерится после санитайза; блоки ```` ```mermaid ```` рисуются диаграммой (mermaid грузится лениво), ```` ```html ```` / ```` ```svg ```` — с переключателем «Просмотр» в shadow DOM.
- Thinking — блок «Размышляю…», закрывается в момент, когда агент переходит к следующему шагу, и показывает длительность.
- Подряд идущие чтения и поиски сворачиваются в одну строку «Изучено: 4 файла, 2 поиска». Чтение — ссылка на файл без раскрытия; поиск раскрывается списком найденных файлов.
- Терминальные команды — карточка `$ cmd` с живым выводом; правки — компактный дифф с контекстом и кнопкой «Diff»; прочие инструменты — аргументы ключ/значение и вывод без JSON-обёрток.
- Вопросы и планы — интерактивные карточки: формы elicitation, вопросы Cursor, Accept/Reject для плана.
- План — чек-лист со статусами шагов.
- Файловые ссылки открывают файл на нужной строке; кнопка diff открывает `vscode.diff`.
- Сжатие контекста — разделитель «Контекст сжат · 182k → 24k» в ленте; если агент прислал сводку, она раскрывается по клику.
- Если лента была внизу, новый текст удерживает скролл; иначе не прыгает.
- Пустой чат показывает подсказку по настройке ACP-команды.

### Композер

- Многострочное поле с автоувеличением, `Enter` — отправить, `Shift+Enter` — новая строка.
- Кнопки Send / Stop / Reconnect.
- Контекст: выделение, файл, папка, проблема; чипы можно удалять.
- Кнопки «+ File», «+ Selection», «+ Problem».
- Выбор модели и config options — только из данных агента.
- Черновик сохраняется на вкладку и не теряется при смене модели, настроек или перезагрузке окна.
- Пока агент работает, `Enter` отправляет сообщение в текущий ход на ближайшей границе шага: если агент объявил `_session/steering` — через это расширение, иначе (Cursor) — конкурентным `session/prompt` сразу после завершения текущего tool-шага. Текущий шаг не обрывается, а ждать финального ответа всего прогона не нужно. `Ctrl+Enter` (`Cmd+Enter` на macOS) ставит сообщение в очередь до конца всего хода. Если агент не принимает конкурентный prompt, сообщение остаётся в очереди и уходит после завершения хода. Пока агент подключается, сообщения тоже встают в очередь.
- Кольцо заполненности контекста рядом с кнопкой отправки; по клику — сколько токенов в контексте и из чего он состоит, сколько потрачено за чат (вход, выход, кэш), стоимость и число сжатий. Данные — из `usage_update` и `usage` в ответе на `session/prompt` (OpenCode). Cursor CLI их не присылает, поэтому для него объём и структура контекста читаются из его локальной сессии `~/.cursor/acp-sessions/<sessionId>/store.db` (только нативный CLI; расход токенов Cursor не сообщает).

### Табы

- Новый чат создаёт вкладку; ACP-процесс и сессия появляются при первом промпте.
- Закрытие вкладки во время running — подтверждение и отмена.
- Переименование вкладки: двойной клик или команда.
- Название по умолчанию — первое сообщение пользователя, обрезанное; вручную можно изменить.
- Вкладки и активная вкладка сохраняются на workspace.
- История каждого чата сохраняется отдельно.
- Сессия из меню истории открывается для чтения без привязки: транскрипт берётся из сохранённого чата, локального стора Cursor или из контейнера агента. Кнопка «Продолжить» привязывает сессию явно и показывает «Переподключить».

### Status bar

- Status bar: активный чат, статус соединения, кнопка Stop при running.
- Клик по статусу фокусирует view.
- Output Channel «ACP Chat»: stderr, protocol log (если включён), ошибки процессов.

### Что пока не реализовано (post-v1)

- Drag-and-drop файлов из Explorer в webview.
- Вставка изображений и вложения в промпт.
- Зеркалирование терминала агента.

## ACP

### Ядро и расширения

Ядро клиента — стандартный ACP v1:

- `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`;
- `_session/steering` — pre-standard расширение для сообщения в текущий ход; включается, если агент объявил `_meta.steering.supported`; иначе используется soft steer конкурентным prompt на границе шага;
- `session/update` (текст, thinking, tool calls, plan);
- `session/request_permission`;
- `configOptions` и выбор модели из ответа агента;
- `authenticate`;
- `elicitation/create` в режимах `form` и `url`.

Cursor-специфичные методы — опциональный слой поверх ядра. Если агент их присылает, клиент показывает соответствующие карточки; если нет, работают стандартные elicitation, plan и permissions. Без Cursor-методов клиент остаётся полностью работоспособным.

### Транспорт

- JSON-RPC 2.0, newline-delimited, поверх stdio.
- Интерфейс `Transport` и реализация `ChildProcessTransport`.
- `spawn` с `shell: false`; `command`, `args`, `cwd`, `env` из настроек.
- Исключение — Windows-обёртки `.cmd`/`.bat`: для них `shell: true`, иначе batch-скрипт не запускается.
- stdout читается построчно; неполные строки остаются в буфере. stderr идёт в Output Channel.
- Никакой интерполяции пользовательских строк в shell.
- Процесс — один на вкладку, ленивый запуск при первом промпте.
- Idle timeout по умолчанию 60 минут; при истечении процесс останавливается, session id сохраняется.
- Максимум активных процессов — 3. Перед запуском нового останавливается самый старый простаивающий; запущенные процессы не вытесняются.
- При закрытии вкладки, деактивации расширения и cancel — остановка процесса и kill дерева процессов.
- На Windows kill дерева через `taskkill /T /F`, на POSIX — kill process group.

Для профиля с `hostBash: true` расширение передаёт `ACP_CHAT_CIDFILE` — путь к ещё не созданному файлу. Обёртка `docker run` должна добавить `--cidfile` на этот путь. При закрытии чата, reconnect, простое и выгрузке расширения клиент читает id и выполняет `docker stop`, затем `docker rm -f`. `--rm` по-прежнему убирает контейнер при обычном выходе. Нативный профиль без `hostBash` контейнер не трогает.

### Инициализация

`initialize` отправляется с:

- `protocolVersion = 1`;
- `clientCapabilities.fs.readTextFile = false`, `writeTextFile = false`, `terminal = false`;
- `clientCapabilities.auth.terminal = true`;
- `clientCapabilities.elicitation.form = true`;
- `clientInfo` (`acp-chat`, версия).

Несовпадение версии протокола — ошибка в чате, без падения расширения. Capabilities и auth-методы агента сохраняются в сессии.

### Сессия

- `session/new` с `cwd = agentCwd` (путь агента, не процесса) и `mcpServers: []`.
- Если сохранён session id и агент поддерживает `session/load` — сессия загружается. История, которую агент проигрывает при load, подавляется: расширение хранит собственную, более полную историю и не дублирует её.
- Если load не удался — notice и новая сессия; чат не ломается.
- При ошибке авторизации — terminal-метод с кнопкой «Open Login Terminal» или `authenticate` для agent-метода. Если способов нет — notice «Authentication required» и предложение reconnect. Циклов retry нет.
- `session/prompt` с content blocks: текст, цитаты выделения/проблемы, `resource_link` для файлов и папок.
- `_session/steering` (pre-standard расширение) с `_meta.steering.idleBehavior = "promptRequired"` — сообщение в текущий ход без второго `session/prompt`. Если агент не рекламирует расширение, клиент ждёт завершения текущего tool-шага и отправляет конкурентный `session/prompt` (soft steer Cursor); отказ агента возвращает сообщение в очередь. `promptRequired`/`failed` расширения возвращают его в голову очереди.
- `session/cancel`; через 2 секунды, если прогон не завершился, процесс убивается.
- Config options: выбранные значения сохраняются на вкладку и отправляются через `session/set_config_option`.
- Модели: `session/set_model`, при `-32601` — fallback на config option `model`. Список моделей — только из ответа агента, без собственного каталога.

### Обновления

Обрабатывать:

- `agent_message_chunk` — текст ассистента;
- `agent_thought_chunk` — thinking, сворачиваемый блок;
- `tool_call` / `tool_call_update` — карточка инструмента, статус, вывод, locations;
- `plan` — план/шаги;
- `usage_update` — заполненность контекста и стоимость; `usage` в ответе `session/prompt` суммируется в расход за чат;
- `compaction_update` / `compaction_summary_chunk` — сжатие контекста (клиент объявляет `clientCapabilities.session.compaction`);
- `available_commands_update` и `current_mode_update` — логировать, не ломать сессию (UI для них в v1 не строится);
- неизвестные notifications — игнорировать.

Неизвестный **request** от агента получает JSON-RPC error `method not found`, чтобы агент не завис. Запросы `fs/*` и `terminal/*` также отклоняются с `-32601`, потому что клиентские capabilities выключены.

### Вопросы, планы, разрешения

- `elicitation/create`:
  - `form` — карточка с полями из `requestedSchema` (text, select, multiselect, boolean, number); кнопки Submit/Decline, при остановке чата — `cancel`;
  - `url` — ссылка открывается во внешнем браузере, ответ `accept`.
- `session/request_permission`:
  - режим `auto`: `allow_once`, затем `allow_always`, затем любой `allow_*`;
  - режим `readOnly`: разрешать только `read` / `search` / `think`, остальные отклонять;
  - если ни один вариант не подходит — cancel/deny.
- В режиме `ask` карточка в ленте ждёт выбор варианта агента. `auto` и `readOnly` отвечают сами.
- Cursor-слой:
  - `cursor/ask_question` — карточка с вариантами и свободным ответом;
  - `cursor/create_plan` — принять/отклонить;
  - `cursor/update_todos` — обновить чек-лист плана;
  - `_meta.parameterizedModelPicker = true` в `initialize` — подсказка Cursor; стандартные агенты её игнорируют.

### Пути

- `pathMap` — массив `{ from, to }`, применяется к tool locations, diff-путям и открытию файлов.
- Сопоставление по самому длинному префиксу; префикс должен заканчиваться на границе пути. Нормализация `\` и `/`; Windows drive letters.
- Путь вне workspace показывается текстом, не открывается.
- `cwd` процесса и `agentCwd` — разные настройки. Для Docker `cwd` — каталог на хосте, `agentCwd` — `/workspace` в контейнере.

## Интеграция с VS Code

### Контекст

- `ACP Chat: Add Selection` — выделение активного редактора с путём и диапазоном строк.
- `ACP Chat: Add File` / `Add Folder` — из Explorer и Command Palette.
- `ACP Chat: Add Problem` — диагностика активного файла (Error/Warning, до 10).
- Контекст показывается чипами в композере; удаляется до отправки.
- Формат цитаты: путь, диапазон строк, fenced code block.

### Файлы и диффы

- Клик по пути в tool call открывает файл на строке.
- Если tool call содержит diff-блок — кнопка «Open diff» открывает `vscode.diff`.
- Если diff-блока нет — открывается файл; для изменений используется встроенный Git.
- Ссылки `http(s)` открываются во внешнем браузере.

### Редактор

- Контекстное меню редактора: Add Selection.
- Контекстное меню Explorer: Add File/Folder.
- Команды в Command Palette.
- Keybinding `Ctrl+Alt+C` / `Cmd+Alt+C` для фокуса чата; пользователь может переназначить.

### Статус

- Status bar: активный чат, статус соединения, кнопка Stop при running.
- Клик по статусу фокусирует view.
- Output Channel «ACP Chat»: stderr, protocol log (если включён), ошибки процессов.

## Настройки

| Настройка | По умолчанию | Назначение |
|---|---|---|
| `acpChat.command` | `agent` | Команда запуска ACP-сервера: `opencode`, `agent` или путь к wrapper-скрипту. |
| `acpChat.args` | `["acp"]` | Аргументы ACP-команды. |
| `acpChat.cwd` | `${workspaceFolder}` | Рабочий каталог ACP-процесса. Должен быть абсолютным. |
| `acpChat.agentCwd` | `""` | `cwd` для `session/new`; пусто — совпадает с `cwd`. Для Docker — `/workspace`. |
| `acpChat.env` | `{}` | Дополнительные переменные окружения. |
| `acpChat.pathMap` | `[]` | Пары `{ from, to }` для перевода путей агента в локальные. |
| `acpChat.idleTimeoutMinutes` | `60` | Остановить процесс после стольких минут простоя; session id сохраняется. |
| `acpChat.maxActiveProcesses` | `3` | Максимум одновременно запущенных ACP-процессов; вытесняется самый старый простаивающий. |
| `acpChat.permissionMode` | `auto` | `auto` — разрешать инструменты автоматически; `readOnly` — только read/search/think; `ask` — карточка с вариантами агента. |
| `acpChat.logProtocol` | `false` | Писать JSON-RPC в Output Channel. |

## Команды

| Команда | Назначение |
|---|---|
| `acpChat.newChat` | Новая вкладка |
| `acpChat.closeChat` | Закрыть активную вкладку |
| `acpChat.renameChat` | Переименовать |
| `acpChat.focusChat` | Показать панель |
| `acpChat.cancel` | Отменить текущий прогон |
| `acpChat.reconnect` | Перезапустить ACP-процесс |
| `acpChat.addSelection` | Добавить выделение |
| `acpChat.addFile` | Добавить файл |
| `acpChat.addFolder` | Добавить папку |
| `acpChat.addProblem` | Добавить диагностику |
| `acpChat.showLogs` | Открыть Output Channel |
| `acpChat.openSettings` | Открыть настройки |

## Хранение

- `globalStorageUri/chats/<id>.json` — метаданные и сообщения чата.
- Запись атомарная: временный файл, затем rename.
- Открытые вкладки и активная вкладка — `workspaceState`, ключ `acpChat.tabs`.
- Session id, выбранная модель, config options, черновик и контекст — в файле чата.
- Длинные строки, включая tool output, обрезаются до 30 КБ перед сохранением.
- Никакой SQLite и native-модулей.
- При деактивации процессы останавливаются, история остаётся.

## Архитектура

```text
src/
  extension.ts       активация, настройки, wiring
  commands.ts        12 команд
  statusbar.ts       status bar
  log.ts             Output Channel и protocol log
  acp/
    types.ts         типы ACP v1, elicitation и Cursor-расширений
    transport.ts     spawn/stdio, line framing, kill tree
    client.ts        JSON-RPC, pending requests, notifications
    session.ts       initialize/new/load/prompt/cancel/config, вопросы
    permissions.ts   auto/readOnly
    paths.ts         pathMap и нормализация путей
  chat/
    manager.ts       вкладки, процессы, idle timeout, streaming
    store.ts         JSON-хранение
    titles.ts        заголовки вкладок
  webview/
    provider.ts      WebviewView, CSP, message bridge
    protocol.ts      host <-> webview
  context/
    selection.ts
    files.ts
    diagnostics.ts

web/
  main.ts            точка входа, state, actions
  tabs.ts            таб-бар
  chat.ts            лента сообщений и карточки
  composer.ts        композер
  markdown.ts        marked + DOMPurify, ссылки
  styles.css         стили на var(--vscode-*)
```

- Extension host владеет процессами, ACP, файлами и настройками.
- Webview только рисует и общается через `postMessage`; прямых запросов к localhost нет.
- HTML с nonce и CSP собирает `provider.ts`; `localResourceRoots` ограничен `dist`.
- Markdown санитизируется; HTML из модели не исполняется.
- Сборка — esbuild: `dist/extension.js` (Node/CJS, `vscode` external), `dist/webview.js` (browser/IIFE), `dist/webview.css` (из `web/styles.css`).
- `npm run build`, `npm run watch`, `npm run typecheck`.
- Тесты: `npm test` собирает `test/*.test.ts` в `out/test` и запускает `node --test`, сейчас 59 тестов. Фейковый ACP-агент — `test/fake-agent.mjs`.
- Упаковка — `vsce package --no-dependencies`; установка через VSIX. `engines.vscode` — стабильный `^1.100.0`.
- Никаких native-модулей и обязательных runtime-зависимостей, кроме bundled JS.

## Ошибки и устойчивость

- Падение процесса: вкладка переходит в `error`, pending requests отклоняются, открытые вопросы закрываются, показывается кнопка Reconnect.
- Ошибка JSON: строка пропускается с записью в лог; следующие сообщения продолжают обрабатываться.
- Таймауты: `initialize` и `session/new/load` — 60 секунд; `session/prompt` без жёсткого таймаута, отменяется пользователем.
- Cancel: `session/cancel`, через 2 секунды — kill процесса.
- Auth error: понятное сообщение, терминал логина или `authenticate`; без циклического retry.
- Merge/конфликты и Git-операции не входят в это расширение.
- При закрытии VS Code все процессы завершаются.

## Проверки

- Unit- и integration-тесты: JSON-RPC framing и partial lines, path mapping (Windows/Unix, longest prefix), permission selection, store, полный цикл с фейковым агентом.
- Фейковый ACP-агент (`test/fake-agent.mjs`) умеет: initialize, session/new, session/load с replay, prompt, thought, tool call, elicitation form, plan, permission request, auth error, crash, cancel.
- Сейчас проходят 59 тестов: `npm test`.
- Ручная проверка (обязательная часть приёмки):
  - OpenCode локально: `opencode acp`, логин через «Open Login Terminal», обычный прогон;
  - Cursor CLI в Docker через wrapper: `docker run --rm -i`, config volume, `NO_OPEN_BROWSER=1`;
  - VS Code Remote-SSH / Dev Container;
  - несколько вкладок и лимит процессов;
  - закрытие вкладки во время running;
  - перезагрузка окна и восстановление истории;
  - цитирование выделения и добавление файла;
  - открытие файла и diff из tool call;
  - форма elicitation, вопрос Cursor и принятие/отклонение плана.

## Критерии готовности v1

- В сайдбаре открывается панель с вкладками; каждый чат — отдельная ACP-сессия.
- Любой стандартный ACP v1 агент запускается через stdio без изменений кода. Автотесты — на фейковом агенте; OpenCode локально и Cursor CLI в Docker — ручные проверки по чек-листу выше.
- Ядро работает без Cursor-методов: initialize, new/load/prompt/cancel, update, permissions, plan, configOptions, authenticate, elicitation form/url.
- Текст, thinking, tool calls, план и вопросы стримятся в UI.
- Cancel останавливает прогон и не оставляет процесс.
- `session/load` восстанавливает сессию, если агент его поддерживает; replay не дублирует историю.
- История и открытые вкладки переживают перезагрузку окна.
- Выделение, файл и проблема добавляются в композер.
- Файловые ссылки и diff открываются корректно с учётом path map.
- Ошибки процесса и auth видны пользователю, расширение не зависает.
- Нет Rust-демона, HTTP-сервера, браузерного UI и собственного каталога провайдеров.
- Расширение ставится из VSIX и готово к Marketplace: только стабильные API, без proposed API и native-модулей.
