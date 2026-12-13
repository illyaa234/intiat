import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { chromium } from 'playwright'

const url = process.env.SEAC_TEST_URL ?? 'http://127.0.0.1:8080'
const seed = JSON.parse(await readFile(new URL('../../backend/seed.json', import.meta.url), 'utf8'))[0]
const building = { ...seed, id: 'browser-' + randomUUID().slice(0, 8), name: 'Тестова будівля', outages: [] }
const api = '/api/buildings/' + building.id
const browser = await chromium.launch()
const page = await browser.newPage({ baseURL: url, viewport: { width: 1440, height: 1000 } })
const errors = []
page.on('pageerror', error => errors.push(error.message))
page.on('response', response => { if (response.status() >= 500) errors.push(response.status() + ' ' + response.url()) })

async function applyScenario(label, optimized = false) {
  await page.getByRole('button', { name: 'Сценарій', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await dialog.getByLabel('Сценарій').selectOption(label)
  await dialog.getByLabel('Увімкнути оптимізацію SEAC').setChecked(optimized)
  await dialog.getByRole('button', { name: 'Підтвердити й застосувати' }).click()
  await dialog.waitFor({ state: 'hidden' })
}

let created = false
try {
  assert.equal((await page.request.post('/api/buildings', { data: building })).status(), 201)
  created = true
  await page.goto('/')
  await page.getByRole('heading', { name: 'Енергетична топологія' }).waitFor()
  await page.getByRole('combobox', { name: 'Поточний об’єкт' }).selectOption(building.id)
  await page.getByRole('heading', { name: building.name, level: 1 }).waitFor()
  await page.getByText('Прямий ефір', { exact: true }).waitFor()
  await page.getByRole('button', { name: /Акумулятор/ }).click()
  assert.equal(await page.getByRole('button', { name: /Акумулятор/ }).getAttribute('aria-pressed'), 'true')
  await page.getByRole('button', { name: 'Батарея', exact: true }).click()
  assert.equal(await page.getByRole('button', { name: 'Батарея', exact: true }).getAttribute('aria-pressed'), 'true')

  await page.getByRole('button', { name: 'Сценарій', exact: true }).click()
  assert.ok(await page.getByRole('button', { name: 'Підтвердити й застосувати' }).isDisabled())
  await page.getByRole('dialog').getByLabel('Сценарій').selectOption('sag')
  await page.getByRole('button', { name: 'Скасувати', exact: true }).click()
  assert.equal((await (await page.request.get(api + '/live')).json()).scenario, 'normal')
  await applyScenario('sag')
  await page.locator('.scenario-pill').getByText('Просадка напруги').waitFor()
  await applyScenario('overload')
  await page.locator('.scenario-pill').getByText('Перевантаження').waitFor()

  await page.getByRole('link', { name: 'Журнал подій', exact: true }).click()
  await page.getByRole('button', { name: 'Підтвердити', exact: true }).first().click()
  await page.getByText('Підтверджено', { exact: true }).waitFor()

  await applyScenario('blackout', true)
  await page.getByText('З оптимізацією SEAC', { exact: true }).waitFor()
  await page.getByRole('link', { name: 'Порівняння', exact: true }).click()
  await page.getByRole('button', { name: 'Запустити порівняння' }).click()
  await page.getByRole('heading', { name: 'Результати порівняння' }).waitFor()
  const numbers = await page.getByRole('row').filter({ hasText: 'Безперервне живлення критичних споживачів' }).getByRole('cell').allTextContents()
  const decimal = value => Number(value.split(' год')[0].replace(',', '.'))
  assert.ok(decimal(numbers[1]) > decimal(numbers[2]), JSON.stringify(numbers))

  await page.getByRole('link', { name: 'Сторінка мешканців' }).click()
  for (const service of ['Водопостачання', 'Опалення', 'Зв’язок', 'Ліфти']) {
    await page.getByRole('heading', { name: service, exact: true }).waitFor()
  }
  await page.reload()
  await page.getByRole('heading', { name: building.name, level: 1 }).waitFor()
  await page.getByRole('link', { name: 'До диспетчерської' }).click()

  await page.getByRole('link', { name: 'Обслуговування', exact: true }).click()
  await page.getByRole('button', { name: 'Додати завдання' }).click()
  await page.getByRole('dialog').getByLabel('Назва').fill('Перевірити АКБ')
  await page.getByRole('button', { name: 'Створити завдання' }).click()
  await page.getByRole('combobox', { name: 'Статус завдання Перевірити АКБ' }).selectOption('done')
  await page.waitForFunction(() => document.querySelector('select[aria-label="Статус завдання Перевірити АКБ"]')?.value === 'done')

  await page.getByRole('link', { name: 'Реєстр об’єктів' }).click()
  await page.getByRole('button', { name: 'Редагувати ' + building.name }).click()
  await page.getByRole('dialog').getByLabel('Назва будівлі').fill('Перевірений об’єкт')
  await page.getByRole('button', { name: 'Зберегти будівлю' }).click()
  await page.getByRole('button', { name: 'Редагувати Перевірений об’єкт' }).waitFor()

  const registryName = 'Будівля ' + building.id
  await page.getByRole('button', { name: 'Додати будівлю' }).click()
  const registryDialog = page.getByRole('dialog')
  await registryDialog.getByLabel('Назва будівлі').fill(registryName)
  await registryDialog.getByLabel('Адреса', { exact: true }).fill('Київ, вул. Тестова, 2')
  await registryDialog.getByText('Споживачі · 4', { exact: true }).click()
  await registryDialog.getByRole('button', { name: 'Додати споживача' }).click()
  await registryDialog.getByLabel('Назва', { exact: true }).last().fill('Резервне освітлення')
  await registryDialog.getByText('Графік відключень · 0', { exact: true }).click()
  await registryDialog.getByRole('button', { name: 'Додати інтервал' }).click()
  await registryDialog.getByRole('button', { name: 'Зберегти будівлю' }).click()
  await page.getByRole('button', { name: 'Видалити ' + registryName }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Видалити будівлю' }).click()
  await page.getByRole('button', { name: 'Видалити ' + registryName }).waitFor({ state: 'hidden' })

  await page.setViewportSize({ width: 390, height: 844 })
  const mobilePicker = page.getByRole('combobox', { name: 'Поточний об’єкт' })
  assert.equal(await mobilePicker.inputValue(), building.id)
  await mobilePicker.selectOption(seed.id)
  await page.locator('.page-location').filter({ hasText: seed.name }).waitFor()
  await mobilePicker.selectOption(building.id)
  await page.getByRole('button', { name: 'Відкрити меню' }).click()
  await page.getByRole('link', { name: 'Огляд об’єкта' }).focus()
  await page.keyboard.press('Escape')
  assert.ok(await page.getByRole('button', { name: 'Відкрити меню' }).evaluate(button => button === document.activeElement))
  await page.getByRole('button', { name: 'Відкрити меню' }).click()
  await page.getByRole('link', { name: 'Огляд об’єкта' }).click()
  await page.getByRole('heading', { name: 'Енергетична топологія' }).waitFor()
  const width = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, visible: window.innerWidth }))
  assert.ok(width.scroll <= width.visible, JSON.stringify(width))
  assert.deepEqual(errors, [])
  console.log('Chromium passed: live, topology, scenario confirmation, events, comparison, public, maintenance, registry and 390px layout')
} finally {
  try {
    if (created) await page.request.delete(api)
    const registry = await page.request.get('/api/buildings')
    if (registry.ok()) {
      for (const row of (await registry.json()).filter(row => row.name === 'Будівля ' + building.id)) {
        await page.request.delete('/api/buildings/' + row.id)
      }
    }
  } finally {
    await browser.close()
  }
}
