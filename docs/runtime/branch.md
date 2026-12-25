# Контракты инструментов

Каждая колонка показывает результат openai() до фильтрации политикой, адаптации провайдером и проверок исполнения. «–» означает отсутствие регистрации, числа обозначают варианты сериализованной схемы parameters в пределах строки. Различия могут касаться только описаний. «·» означает отсутствие обязательных полей на верхнем уровне. Подробные схемы и описания есть в одноимённом JSON.

- G — базовый глобальный каталог. P — новый проект с исходными правами. H — тот же этап с правами файлов, Git, терминала и передачи данных.
- C — реконструкция локального чата с привязкой, разрешённой передачей, браузером и данными без делегатов. D — обследование. S и W — одинаковый этап с a.md и целями «Изучи источник» и «Изучи сайт». K — исходник Kotlin. R — веб, таблица и записи. A — этап Android с build.gradle без отдельных разрешений устройства. C, D, S, W, K, R, A используют одну автономную политику с условным ID образа.
- T — отдельный Telegram Remote с разрешениями чтения, сети, статистики и артефактов. E — опциональное делегирование координатора с тестовой конфигурацией. Колонки не суммируются.
- Это срезы регистрации, а не все комбинации прав. Динамические схемы серверов MCP, условный project.finding и команды интерфейса вне таблицы. probe.cjs вызывает фабрики без исполнения инструментов. Для повторения запустите node /путь/к/probe.cjs имя из чистой копии нужной ревизии с зависимостями. Если создать конфигурацию вручную, результаты могут отличаться.

| Инструмент | G | P | H | C | D | S | W | K | R | A | T | E | Обязательные поля |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Всего 90 | 41 | 8 | 12 | 64 | 3 | 15 | 27 | 15 | 30 | 29 | 13 | 9 |  |
| android.devices | – | – | – | 1 | – | – | – | – | – | – | – | – | · |
| android.discover | 1 | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.emulator_start | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.emulator_status | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.emulator_stop | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.export | – | – | – | 1 | – | – | – | – | – | – | – | – | apk, path |
| android.gradle | – | – | – | 1 | – | – | – | – | – | 1 | – | – | image, task, files |
| android.install | – | – | – | 1 | – | – | – | – | – | 1 | – | – | apk |
| android.instrument | – | – | – | 1 | – | – | – | – | – | 1 | – | – | apk |
| android.launch | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.local_gradle | – | – | – | 1 | – | – | – | – | – | – | – | – | task |
| android.logcat | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.physical_install | – | – | – | 1 | – | – | – | – | – | – | – | – | apk, serial |
| android.project | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.readiness | – | – | – | 1 | – | – | – | – | – | 1 | – | – | image, task, files |
| android.screenshot | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| android.tap | – | – | – | 1 | – | – | – | – | – | 1 | – | – | x, y |
| android.ui | – | – | – | 1 | – | – | – | – | – | 1 | – | – | · |
| artifact.create | – | – | – | – | – | – | – | – | – | – | 1 | – | name, format, text |
| artifact.list | – | – | – | – | – | – | – | – | – | – | 1 | – | · |
| artifact.read | – | – | – | – | – | – | – | – | – | – | 1 | – | id |
| browser.click | 1 | – | – | 1 | – | – | – | – | – | – | – | – | selector |
| browser.close | 1 | – | – | 1 | – | – | – | – | – | – | – | – | · |
| browser.eval | 1 | – | – | 1 | – | – | – | – | – | – | – | – | expression |
| browser.goto | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | url |
| browser.handle_file_chooser | 1 | – | – | 1 | – | – | – | – | – | – | – | – | selector, paths |
| browser.persist | – | – | – | – | – | – | 1 | – | 1 | – | – | – | source, dataset |
| browser.read | – | – | – | – | – | – | 1 | – | 1 | – | – | – | · |
| browser.screenshot | 1 | – | – | 1 | – | – | – | – | – | – | – | – | · |
| browser.scroll | – | – | – | – | – | – | 1 | – | 1 | – | – | – | · |
| browser.tabs.close | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | tabId |
| browser.tabs.create | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | · |
| browser.tabs.info | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | tabId |
| browser.tabs.list | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | · |
| browser.tabs.switch | 1 | – | – | 1 | – | – | 1 | – | 1 | – | – | – | tabId |
| browser.telegram_cancel | 1 | – | – | 1 | – | – | – | – | – | – | – | – | · |
| browser.telegram_send | 1 | – | – | 1 | – | – | – | – | – | – | – | – | · |
| browser.type | 1 | – | – | 1 | – | – | – | – | – | – | – | – | selector, text |
| browser.upload_file | 1 | – | – | 1 | – | – | – | – | – | – | – | – | selector, path |
| browser.upload_files | 1 | – | – | 1 | – | – | – | – | – | – | – | – | selector, paths |
| data.export | – | – | – | 1 | – | – | 1 | – | 1 | – | – | – | dataset, columns, output |
| data.merge | – | – | – | – | – | – | – | – | 1 | – | – | – | path, records |
| data.read | – | – | – | 1 | – | – | 1 | – | 1 | – | – | – | · |
| data.save | – | – | – | 1 | – | – | 1 | – | 1 | – | – | – | dataset, key, columns, records |
| delegate.ask | – | – | – | – | – | – | – | – | – | – | – | 1 | provider, text |
| delegate.cancel | – | – | – | – | – | – | – | – | – | – | – | 1 | task_id |
| delegate.list | – | – | – | – | – | – | – | – | – | – | – | 1 | · |
| delegate.list_tasks | – | – | – | – | – | – | – | – | – | – | – | 1 | · |
| delegate.result | – | – | – | – | – | – | – | – | – | – | – | 1 | task_id |
| delegate.review | – | – | – | – | – | – | – | – | – | – | – | 1 | provider, text |
| delegate.status | – | – | – | – | – | – | – | – | – | – | – | 1 | task_id |
| delegate.submit | – | – | – | – | – | – | – | – | – | – | – | 1 | provider, text |
| delegate.task | – | – | – | – | – | – | – | – | – | – | – | 1 | worker, kind, text |
| document.convert | 1 | – | – | 1 | – | – | – | – | – | – | – | – | input, output |
| document.create | 1 | – | – | 1 | – | – | – | – | 2 | – | – | – | output / output |
| document.ocr | 1 | – | – | 1 | – | – | – | – | – | – | – | – | input |
| document.pdf_pages | 1 | – | – | 1 | – | – | – | – | – | – | – | – | output, inputs |
| document.read | 1 | – | – | 1 | – | – | – | – | 1 | – | – | – | input |
| document.replace | 1 | – | – | 1 | – | – | – | – | – | – | – | – | input, output, find, replacement |
| fs.delete | 1 | – | – | 1 | – | – | – | – | – | – | – | – | path |
| fs.edit | 1 | 1 | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | path, before, after |
| fs.list | 1 | 2 | 2 | 1 | 2 | 2 | 2 | 2 | 2 | 2 | – | – | · / · |
| fs.mkdir | 1 | – | – | 1 | – | – | – | – | – | – | – | – | path |
| fs.move | 1 | – | – | 1 | – | – | – | – | – | – | – | – | from, to |
| fs.read | 1 | 2 | 2 | 1 | 2 | 2 | 2 | 2 | 2 | 2 | – | – | path / path |
| fs.search | – | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | 1 | – | – | query |
| fs.write | 1 | 1 | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | path, content |
| project.create | 1 | – | – | 1 | – | – | – | – | – | – | – | – | name |
| project.list | 1 | – | – | 1 | – | – | – | – | – | – | – | – | · |
| project.run | 1 | – | – | 1 | – | – | – | – | – | – | – | – | name |
| project.test | 1 | – | – | 1 | – | – | – | – | – | – | – | – | name |
| reader.back | – | – | – | – | – | – | – | – | – | – | 1 | – | · |
| reader.capture | – | – | – | – | – | – | – | – | – | – | 1 | – | · |
| reader.close | – | – | – | – | – | – | – | – | – | – | 1 | – | · |
| reader.follow | – | – | – | – | – | – | – | – | – | – | 1 | – | index |
| reader.open | – | – | – | – | – | – | – | – | – | – | 1 | – | url |
| reader.scroll | – | – | – | – | – | – | – | – | – | – | 1 | – | offset |
| reader.view | – | – | – | – | – | – | – | – | – | – | 1 | – | · |
| system.environment | 1 | 1 | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | · |
| system.version | 1 | 1 | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | program |
| system.which | 1 | 1 | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | program |
| terminal.build | – | – | – | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | executable |
| terminal.http | – | – | – | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | url |
| terminal.output | – | – | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | jobId, stream |
| terminal.run | 1 | – | 1 | 2 | – | 2 | 2 | 2 | 2 | 2 | – | – | cmd / · |
| terminal.script | – | – | – | 1 | – | 1 | 1 | 1 | 1 | 1 | – | – | path |
| text_stats | – | – | – | – | – | – | – | – | – | – | 1 | – | text |
| weather | 1 | – | – | – | – | – | – | – | – | – | – | – | city |
| web.read | 1 | – | 1 | 1 | – | 1 | 1 | 1 | 1 | 1 | 2 | – | url / url |
| web.search | 1 | – | 2 | 1 | – | 2 | 2 | 2 | 2 | 2 | 3 | – | query / query / query |
