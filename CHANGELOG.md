# CHANGELOG

## Не выпущено
- Добавлены аккаунты Ely.by: вход по нику или e-mail (с 2FA), скины и серверы Ely.by через authlib-injector.
- Токены сессии скрываются в логе запуска и отчётах о краше.

## 1.3.0
- Исправлена ошибка `getOptiFineBuild is not defined`: добавлен поиск релизов на официальной странице OptiFine по точной версии Minecraft. Выбирается стабильная совместимая сборка; preview используется только если стабильной совместимой сборки нет.
- Исправлена установка Forge/NeoForge в отдельную папку Tusklo: перед запуском установщика создаётся минимальный служебный `launcher_profiles.json`, поэтому больше не требуется предварительно запускать официальный Minecraft Launcher. Существующий файл профилей сохраняется; повреждённый резервируется перед восстановлением.
- Полностью удалён Tusklo Benchmark: кнопка, клиентский JAR, исходники и код запуска.
- Добавлена поддержка новых установок с Vanilla, Fabric, Quilt, Forge, NeoForge и автоматической установкой OptiFine.
- OptiFine убран из каталога модов. Он выбирается при создании установки; лаунчер скачивает JAR с официального зеркала и размещает его в папке mods совместимой Forge/NeoForge-сборки.
- Добавлена поддержка категорий модов, ресурспаков, модпаков и шейдеров через Modrinth и CurseForge. При переключении категории/источника каталог карточек запрашивается заново, устаревшие ответы не перезаписывают новые результаты.
- Добавлен импорт Modrinth `.mrpack` и CurseForge `.zip` в отдельные установки с версиями игры и загрузчика из манифеста.
- Список версий Minecraft загружается с основного и резервных адресов, кэшируется локально и может быть обновлён из диалога создания установки.
- Улучшено исправление сборки: ID отсутствующих зависимостей извлекаются из логов, затем ищутся на Modrinth и CurseForge; интерфейс показывает названия найденных проектов, а автоматическая установка выполняется только при точном совпадении идентификатора.
- Добавлена проверка хешей файлов Modrinth-модпаков и защита путей при распаковке overrides.

## 1.2.0
- Добавлены аккаунты Microsoft и офлайн-аккаунты, мультиаккаунт.
- Добавлена диагностика ошибок Minecraft по `latest.log` и `crash-reports`.
- Добавлены случайные фоны, изображения логотипа и локальная аватарка.
- Обновлены пиксельные углы кнопок и главный экран.


## 1.3.0 — OptiFine auto-install fix
- Removed the external OptiFine installer flow that required the official Minecraft Launcher.
- Added lookup of compatible OptiFine releases on the official downloads page.
- Added automatic compatible Forge/NeoForge setup, official mirror download, JAR validation, and per-instance `mods` installation.
- Added an instance marker so an already-installed OptiFine profile can launch without contacting the OptiFine site again.
- Unsupported Minecraft/loader combinations now fail with a clear message instead of attempting an incompatible installation.


## 1.3.0 — исправление загрузки Forge
- Добавлен приоритетный источник BMCLAPI для списка версий и установщика Forge.
- Добавлено резервное зеркало NJU и возврат к официальному Maven Forge.
- В установщик Forge передаётся `--mirror`, чтобы его внутренние зависимости тоже скачивались через зеркало.
- Добавлена проверка сигнатуры JAR; HTML-страницы ошибок не сохраняются как установщики.
- Источник BMCLAPI указывается в журнале загрузки.
