# ST Multiplayer Relay Extension

Расширение подключает открытую вкладку SillyTavern к relay-серверу и принимает команды.

## Что делает

- подключается к relay по готовому `Relay WS URL`
- держит reconnect после успешного ручного подключения
- принимает `submit_turn`
- принимает `regenerate`
- отправляет общий ход в текущий чат SillyTavern как user message
- запускает обычную генерацию SillyTavern
- ждёт финальный ответ и отправляет его назад в relay

## Установка

1. Перейдите в раздел расширений SillyTavern
2. Скопируйте ссылку на данный репозиторий: https://github.com/MakksSh/SillyTavern-MultiplayerExtension.git
3. Установите расширение в SillyTavern

## Использование

1. На странице `/admin` в relay создайте комнату.
2. Скопируйте `Extension WS URL`.
3. Вставьте его в настройку `Relay WS URL` внутри расширения.
4. Нажмите `Connect`.
5. Оставьте нужный чат SillyTavern открытым.

Если relay или сеть временно пропадут, extension попробует переподключиться автоматически до 10 раз с интервалом 5 секунд.

Если `Relay WS URL` невалиден или relay отвечает ошибкой pairing (`Room not found`, `Invalid host pairing key` и т.д.), extension прекращает автопереподключение и ждёт ручного исправления URL или нового `Extension WS URL`.
