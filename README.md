# Семейный диск в Telegram

Telegram Mini App для домашнего хранилища. На Raspberry Pi с Ubuntu Server можно просматривать папки в виде списка или плиток, искать и сортировать файлы, смотреть фото, скачивать и загружать файлы. В областях с записью доступны создание папок, переименование и перенос в пределах одного хранилища. Раздел «Статус Pi» показывает нагрузку CPU, температуру, память, время работы и свободное место. Backend проверяет подпись Telegram и список обособленных Telegram ID.

## Публикация релиза

Поменяйте `VERSION` на следующий стабильный тег, например `v0.2.1`, и отправьте изменения в `main`. GitHub Actions проверит приложение и опубликует GitHub Release с файлом `telegram-drive-linux.zip`. Повторный запуск для опубликованного тега пропускается. Для ручного запуска workflow выберите ветку или первый коммит релиза.

Для существующей установки архивы вручную переносить не нужно. Обновляющая служба скачивает последний стабильный релиз и сверяет SHA-256 по GitHub. После перезапуска она проверяет версию через локальный `/healthz` и возвращает предыдущую версию при ошибке. Проверка выполняется ежедневно в 04:00 по времени Raspberry Pi с задержкой до 15 минут. Ручной запуск и журнал:

```bash
sudo systemctl start telegram-drive-update.service
sudo journalctl -u telegram-drive-update.service -n 40 --no-pager
systemctl list-timers telegram-drive-update.timer
```

## Однократное подключение обновлений на Raspberry Pi

На Pi должна существовать папка `/srv/storage/family`, доступная группе `familyshare`. В существующей установке сохраните `/etc/telegram-drive.env`. Для новой установки создайте этот файл из `telegram-drive.env.example` с правами `0600`, укажите токен бота и числовые Telegram ID. Токен хранится только на Pi. Если ID ещё неизвестны, оставьте список пустым: каждый подписанный пользователь увидит свой ID без доступа к файлам.

```bash
git clone https://github.com/Svvyppy/telegram-drive.git ~/telegram-drive-source
cd ~/telegram-drive-source
sudo sh deploy/install-updater.sh Svvyppy/telegram-drive
curl -fsS http://127.0.0.1:8765/healthz
```

Установщик сохраняет старую папку `/opt/telegram-drive` как резерв для первого обновления, если она существует. Самое первое скачивание релиза запускается сразу. Если Release ещё создаётся, повторите `sudo systemctl start telegram-drive-update.service` после публикации. Перезапуск приложения может прервать текущую передачу файлов.

## Автозапуск ngrok и сетевых служб

Приложение при установке получает автозапуск вместе с таймером обновления. Если для публикации используется ngrok, сохраните токен в отдельном файле:

```bash
sudo test -e /etc/telegram-drive-ngrok.env ||
  sudo install -m 0600 /dev/null /etc/telegram-drive-ngrok.env
sudoedit /etc/telegram-drive-ngrok.env
```

В этот файл добавьте `NGROK_AUTHTOKEN=ваш_токен_ngrok`. Остановите ручной `ngrok http` через Ctrl+C и выполните:

```bash
sudo systemctl enable --now telegram-drive-ngrok.service
sudo systemctl enable smbd.service tailscaled.service happ-vpn.service
systemctl status telegram-drive telegram-drive-ngrok smbd tailscaled happ-vpn --no-pager
```

Команда для `happ-vpn.service` относится к установке, где Happ CLI уже работает через systemd. У ngrok сохранится адрес, назначенный тому же аккаунту. В @BotFather используйте его в `/setmenubutton`. Если работаете через другой публичный HTTPS-прокси, служба ngrok не требуется. Публикуйте только HTTP-приложение на `127.0.0.1:8765`.

## Работа с файлами

Кнопка «⋯» рядом с объектом открывает меню. Чтобы перенести файл или папку, выберите «Переместить», укажите папку назначения и подтвердите. При совпадении имён исходные данные сохраняются. Поиск работает внутри открытой папки. Для просмотра поддерживаются JPEG, PNG, GIF, WebP, AVIF и BMP размером до 12 МиБ.

Показатели на экране «Статус Pi» можно обновить вручную. Температура отображается, если доступен системный датчик. Свободное место вычисляется для файловой системы каждого настроенного хранилища.

## Загрузка

Внутри папки нажмите **«Загрузить файлы»**, выберите один или несколько файлов. Файлы передаются последовательно с отображением прогресса. Если имя занято, переименуйте файл на устройстве и повторите. Прерванная запись не появляется под конечным именем. Предел по умолчанию — 128 МиБ на файл. Публичный прокси или тариф может устанавливать собственный меньший предел.

Параметры в `/etc/telegram-drive.env`:

```dotenv
DRIVE_ROOTS='{"Family":"/srv/storage/family"}'
UPLOAD_DRIVES='["Family"]'
MAX_UPLOAD_MIB=128
```

Для записи на другой диск добавьте его в `DRIVE_ROOTS` и `UPLOAD_DRIVES`, дайте группе `familyshare` права на запись и добавьте путь в `ReadWritePaths` службы через `sudo systemctl edit telegram-drive`. После изменения конфига перезапустите приложение. Архив резервных копий оставляйте за пределами путей Mini App.

Проверки на Pi:

```bash
curl -fsS http://127.0.0.1:8765/healthz
sudo journalctl -u telegram-drive -n 40 --no-pager
namei -l /srv/storage/family
```
