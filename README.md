# Agent Fleet для OpenCode

Плагин для OpenCode (V2, 2.2.x–2.6.x+), который добавляет **параллельный запуск и управление агентами на любых моделях, подключённых к OpenCode**: Claude, GPT, DeepSeek, GLM 5.3, Qwen, Kimi, локальные OpenAI-совместимые провайдеры — всё, что видно в `ctx.model.list()`.

Идея взята из харнесса Real (много агентов в одном окне, «стена» чатов, drag & drop), но реализована как нативный плагин OpenCode и использует только его собственные сессии, модели, тему и элементы интерфейса.

## Что внутри

- **Server part** (`src/index.ts`, `src/engine.ts`) — движок флота:
  - запуск N параллельных сессий OpenCode на одну задачу (fan-out) или разных задач по своим моделям (`tasks[]`, `models[]` — модели раздаются по кругу);
  - выбор модели для каждой линии: `provider/model`, `provider/model#variant`, или «модель по умолчанию»;
  - ограничение параллельности (очередь остальных линий);
  - статусы линий: `queued → starting → running → waiting (permission/form) → succeeded | failed | stopped`;
  - управление: сообщение в линию (возобновляет завершённую, ставится в очередь работающей), остановка одной/всех, повтор (retry), смена модели на лету, перемещение между группами, удаление, ожидание завершения, каталог моделей/агентов;
  - персистентность состояния в хранилище плагина OpenCode (по папке проекта);
  - RPC-контракт (`src/rpc.ts`) для TUI и Desktop;
  - инструменты для агентов: `fleet_launch`, `fleet_status`, `fleet_wait`, `fleet_send`, `fleet_stop`, `fleet_retry`, `fleet_models`.
- **TUI part** (`src/tui.tsx`) — терминальный интерфейс в стиле OpenCode (цвета из `context.theme`):
  - полноэкранная доска `/fleet` (список линий по группам, статусы, модель, время, стоимость, токены, фрагмент вывода/ошибки);
  - клавиши: `n` — новый параллельный запуск (диалоги prompt → выбор модели → число линий), `Enter` — открыть сессию линии, `a` — сообщение, `m` — модель, `s` — стоп, `x` — стоп всё, `r` — retry, `d` — удалить, `g` — переместить в группу, `h` — помощь, `Esc` — назад;
  - слэш-команды: `/fleet`, `/fleet new <текст>`, `/fleet <текст>`, `/fleet stop`, `/fleet disable`;
  - команды палитры: Fleet: Open board / New parallel run… / Stop all runs / Agent Fleet: Disable plugin;
  - строка статуса в футере сайдбара.
- **Desktop GUI part** (`gui/init.ts`, `gui/plugin.toml`, контракт 1.22+) — панель **Fleet** в боковой области сессии OpenCode Desktop:
  - тот же движок через `Server.RpcAsync`;
  - визуал на семантических токенах темы OpenCode (`bg-base`, `surface-1`, `border-weak`, `status-*`, `text-*`) — выглядит как остальной OpenCode, следует светлой/тёмной теме;
  - **drag & drop** (нативные API хоста `ui.dragItem` / `ui.dropZone` / `onFileDrop`):
    - перетаскивание карточки линии на другую карточку — перестановка (before/after);
    - перетаскивание карточки на группу (или пустую группу) — перенос в группу (аналог «перетащить чат в Space» из Real);
    - перетаскивание чипа модели из палитры моделей на линию — смена модели линии;
    - drop файлов из проводника на композер — вложения для нового запуска; на карточку линии — отправить файлы в эту линию;
  - страница настроек **Settings → Agent Fleet**: лимит параллельности, модель по умолчанию, агент по умолчанию, кнопка **Disable…** (kill switch);
  - команды палитры и слэш `/fleet` (+ аргументы `new`, `stop`, `disable`), слот `sidebar.footer`.
- **Kill switch** (`src/config.mjs`, `bin/opencode-fleet.mjs`):
  - комментарии и форматирование `opencode.json(c)` сохраняются (JSONC-редактор без потери комментариев; при неразбираемом файле — безопасный fallback);
  - выключение удаляет положительные записи плагина из всех найденных конфигов и добавляет документированную негативную запись `"-opencode-agent-fleet"` в `plugins` (она подавляет и legacy-запись в `plugin`);
  - пока плагин выключен, OpenCode его вообще не загружает: исчезают инструменты `fleet_*`, команды, слэш, TUI-маршрут/слоты, Desktop-панель/настройки/слот, RPC, подписки на события и таймеры. В конфиге не остаётся ничего, кроме собственной записи плагина; данные флота лежат в хранилище плагина и ни на что не влияют.

## Установка (2–5 кликов)

Требуется OpenCode 2.x (проверено на 2.2.5 и 2.6.6) и Node 18+ / Bun для CLI-хелпера.

Вариант 1 — официальная команда OpenCode (одна команда, сама правит глобальный `opencode.json` и ставит пакет с GitHub):

```sh
opencode plugin add github:linwetalion/opencode-agent-fleet
```

Вариант 2 — из этого репозитория (локальный чекаут, тоже одна команда):

```sh
node bin/opencode-fleet.mjs install --local
```

Вариант 3 — вручную: добавить строку `"opencode-agent-fleet"` в массив `plugins` в `~/.config/opencode/opencode.json` (или `github:linwetalion/opencode-agent-fleet`).

После сохранения конфига OpenCode перезагружает плагины сам; если что-то не подхватилось — `/reload` в TUI или перезапуск сервиса (`opencode service restart`).

## Выключение (1–2 клика / одна команда)

Любой способ ниже полностью выключает плагин:

- **TUI**: `/fleet disable` → подтвердить, или команда палитры **Agent Fleet: Disable plugin**.
- **Desktop**: Settings → **Agent Fleet** → **Disable…**, или команда палитры **Agent Fleet: Disable plugin**, или `/fleet disable`.
- **CLI**: `opencode-fleet disable` (или `node bin/opencode-fleet.mjs disable`).
- **Вручную**: добавить `"-opencode-agent-fleet"` в массив `plugins` в `opencode.json`. OpenCode поддерживает негативные шаблоны в `plugins` (см. https://opencode.ai/docs/plugins#control).

После перезагрузки конфига OpenCode не видит плагин: ни тулов, ни команд, ни панелей, ни RPC, ни фоновых таймеров. `opencode-fleet status` показывает текущее состояние.

Включить обратно:

```sh
opencode-fleet enable            # снимает kill switch и возвращает github-спеку
opencode-fleet enable --local    # или локальный путь
```

## Использование

### TUI

```
/fleet                       открыть доску флота
/fleet new Починить логин     открыть диалог запуска с заполненным промптом
/fleet stop                  остановить все активные/очередные линии
/fleet disable               kill switch
```

На доске: `n` — запуск, `Enter` — открыть сессию линии в OpenCode, `a` — сообщение, `m` — модель, `s` — стоп, `x` — стоп всё, `r` — retry, `d` — удалить с доски, `g` — перенести в группу, `h` — справка.

### Desktop

Панель **Fleet** открывается командой палитры **Agent Fleet: Open board** или `/fleet`. В панели:

1. Выберите модель (список — все подключённые к OpenCode чат-модели), число линий (1–12) и группу.
2. Впишите задачу (или перетащите файлы в композер) и нажмите **Launch**.
3. Управляйте карточками: Open / Stop / Message… / Model… / Retry / Remove; перетаскивайте карточки и чипы моделей, бросайте файлы на карточку.

### Инструменты для агентов

- `fleet_launch` — запустить параллельные линии:
  ```json
  {"prompt": "Найди причину падения теста login", "count": 3, "models": ["deepseek/deepseek-chat", "zhipu/glm-5.3"], "wait": false}
  ```
  или `tasks`: `[{"prompt": "...", "model": "provider/model", "title": "...", "group": "...", "files": ["..."]}]`.
  Если модель не указана, линия наследует модель вызывающей сессии (для инструмента) или модель по умолчанию (для UI/настроек). `wait: true` ждёт завершения и возвращает вывод.
- `fleet_status` — список линий (или одна с `id`).
- `fleet_wait` — дождаться линий (`id`, `ids`, `all`, `timeoutSec`).
- `fleet_send` — сообщение/файлы в линию (`delivery`: `queue` по умолчанию или `steer`).
- `fleet_stop` — остановить линию (`id`) или всё (`all: true`).
- `fleet_retry` — повторить линию (клон с тем же промптом/файлами, можно с другой моделью).
- `fleet_models` — список доступных моделей (`query`, `limit`).

## Совместимость

- Плагин написан под V2 plugin API (`@opencode/plugin`): server (`Plugin.define`), TUI (`@opencode/plugin/tui`), Desktop GUI (`./gui-experimental`, контракт `1.22`).
- Ответы клиента нормализуются защитно: принимаются обёртки `{data}`, `{output}`, `{data,cursor}`, которые встречались в V2 2.2.x и 2.6.x.
- События и `session.wait` дополняются периодической сверкой `session.get`, поэтому пропущенное событие не оставляет линию в `running` навсегда.
- GUI-часть требует OpenCode Desktop с контрактом 1.22+ (есть в актуальных версиях OpenCode). Server и TUI работают в обычном `opencode` 2.x.

## Ограничения

- Общая рабочая папка для линий по умолчанию (изоляция через git worktree пока не автоматизирована; можно передавать разные `directory` в `tasks`).
- В TUI нет мышиного drag & drop (клавиатурные аналоги в панели и `g` — перенос в группу).
- Состояние флота хранится в хранилище плагина OpenCode по папке проекта; при выключении плагина оно никуда не исчезает, но и не используется OpenCode.

## Разработка и проверки

```sh
npm install --ignore-scripts
node --test tests/unit.test.mjs     # JSONC-редактор, install/enable/disable/status
node tests/gui-harness.mjs          # headless-проверка панели GUI: launch, DnD, кнопки, настройки, команды
npx tsc --noEmit --target ES2022 --module ESNext --moduleResolution Bundler --jsx react-jsx --jsxImportSource @opentui/solid --strict --skipLibCheck --types bun src/index.ts src/tui.tsx src/engine.ts src/util.ts src/rpc.ts
```

Интеграционная проверка движка на реальном OpenCode описана в `tests/integration.md`.

## Лицензия

MIT — см. `LICENSE`.

Проект: https://github.com/linwetalion/opencode-agent-fleet
