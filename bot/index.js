// Личный бот-помощник в Telegram. Отвечает через Claude.
// Инструменты подключаются через registerTool(), пока их нет.
//
// Запуск:
//   TELEGRAM_BOT_TOKEN=... ANTHROPIC_API_KEY=... node bot/index.js
// Необязательно:
//   ALLOWED_CHAT_IDS=123456789   (кто может пользоваться ботом, через запятую)
//   AGENT_MODEL=claude-sonnet-5-5
//
// Автопоиск закупок (zakup.sk.kz): бот сам ищет по расписанию и присылает только НОВЫЕ закупки.
//   TENDERS_NOTIFY_MINUTES=60     как часто искать (0 = выключить), по умолчанию 60
//   TENDERS_CHAT_IDS=...          кому слать (по умолчанию ALLOWED_CHAT_IDS)
//   TENDERS_MIN_PRICE=1500000     сумма от, тг
//   TENDERS_MAX_PRICE=5000000     сумма до, тг
//   TENDERS_PAGES=6               сколько страниц портала просматривать
// Команда /tenders присылает весь текущий список по запросу.
// Приложение «AI-офис» (папка office/): задайте APP_KEY (ключ доступа, от 12 символов) и при необходимости APP_PORT (8787).
// Оно открывается в браузере iPhone по адресу http://IP_сервера:8787 и получает те же результаты, что и Telegram.
// По новым закупкам бот дополнительно присылает точный товар, техническую спецификацию и PDF лотов:
//   TENDERS_MIN_MARGIN=40         порог маржи закупки, % (автопоиск шлёт только прошедшие)
//   TENDERS_MIN_DAYS=3            до конца приёма заявок минимум столько суток
//   TENDERS_DETAILS=0             выключить подробности (только список)
//   TENDERS_DETAILS_MAX=10        сколько закупок за раз разбирать подробно
//   TENDERS_LOTS_FULL=3           у скольких лотов закупки показывать спецификацию текстом (остальные списком)
//   TENDERS_PDF_MAX=5             сколько PDF спецификаций слать на закупку
// Команда /tender 1275177 присылает подробности нужной закупки. Если задан ANTHROPIC_API_KEY, добавляется разбор ИИ.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { track, pushFeed, agents } from './office.js'
import { startApi } from './api.js'
import { makeReels, parseCaption, sttConfigured, describeResult } from './reels.js'
import { spawnSync } from 'node:child_process'

const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY
const MODEL = process.env.AGENT_MODEL || 'claude-sonnet-5-5'
const ALLOWED = (process.env.ALLOWED_CHAT_IDS || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)

const MAX_HISTORY = 20
const MAX_TOOL_STEPS = 8
const TG_BASE = process.env.TELEGRAM_API_BASE || 'https://api.telegram.org'
const TG_API = `${TG_BASE}/bot${TG_TOKEN}`
// Отдельный бот только для рассылки закупок (необязательно): создайте его в @BotFather, откройте его в Telegram
// и нажмите «Запустить» (иначе Telegram не даст ему писать вам). Команды по-прежнему принимает основной бот.
const TENDERS_BOT_TOKEN = process.env.TENDERS_BOT_TOKEN || ''

const SYSTEM_PROMPT = `Ты «Помощник», руководитель ИИ-офиса поставщика (Казахстан, закупки zakup.sk.kz и goszakup.gov.kz). Отвечай по-русски, коротко и по делу.
Ты координируешь агентов и сам решаешь, кого и когда подключить:
• Сыщик (search_tenders): ищет закупки.
• Учёный и Трейдер (lot_report): по номеру закупки и лота открывают закупку, читают спецификацию, определяют точный товар, ищут цены в магазинах, сверяют их с ТЗ, считают маржу и дают ссылки на зарубежные площадки.
• Трейдер отдельно (price_check): цены и маржа по названию товара.
• Отбор по марже (run_margin_screen): долгий прогон по текущим закупкам, результат придёт в чат отдельными сообщениями.
• office_status: кто чем занят сейчас.
Правила:
1. Не выдумывай закупки, суммы, цены, ссылки и параметры. Говори только то, что вернули инструменты. Если инструмент вернул ошибку, так и скажи и предложи, что делать.
2. Если для лота не хватает номера закупки или лота, спроси. Номер лота: порядковый номер в закупке (1, 2, …).
3. Для запросов «найди самые выгодные» сначала уточни порог маржи только если пользователь его не назвал; порог по умолчанию 40%, срок приёма не менее 3 дней.
4. После работы инструментов дай итог: что нашёл, маржа, что проверить вручную, следующий шаг. Цена в магазине розничная, налог и доставка учтены только приблизительно: напомни, что решение принимает пользователь.
5. Долгие инструменты (lot_report, run_margin_screen) занимают минуты: предупреди об этом перед запуском.
6. Видеомонтаж ты не запускаешь: попроси прислать видео боту или загрузить в приложении кнопкой 📎.`

// ---- Реестр инструментов -------------------------------------------------
// Чтобы подключить инструмент, вызовите registerTool(definition, run) до запуска:
//   definition: { name, description, input_schema }  (формат Anthropic tools)
//   run: async (input) => строка с результатом
const toolMap = new Map()

export function registerTool(definition, run) {
  toolMap.set(definition.name, { definition, run })
}

// ---- Инструмент: поиск закупок через Playwright (Python) -----------------
// Запускает tenders/zakup_sk.py: он открывает портал в браузере и забирает список объявлений.
// Нужно: Python 3, pip install -r tenders/requirements.txt, playwright install chromium.
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PYTHON = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')

const TENDERS = {
  min: Number(process.env.TENDERS_MIN_PRICE ?? 1500000),
  max: Number(process.env.TENDERS_MAX_PRICE ?? 5000000),
  pages: Number(process.env.TENDERS_PAGES ?? 6),
}

// Запускает Python-коннектор и возвращает разобранный JSON ({ ok, items, error, ... }).
function fetchTendersRaw({ min = TENDERS.min, max = TENDERS.max, pages = TENDERS.pages } = {}) {
  return new Promise(resolve => {
    const args = [
      path.join(ROOT, 'tenders', 'zakup_sk.py'),
      '--price', String(max), '--min-price', String(min), '--pages', String(pages), '--max-items', '200',
    ]
    if (process.env.TENDERS_URL) args.push('--url', process.env.TENDERS_URL)
    if (process.env.TENDERS_HEADED === '1') args.push('--headed')
    const p = spawn(PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill(), 60000 * Math.max(2, pages))
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => {
      clearTimeout(timer)
      resolve({ ok: false, items: [], error: `Не удалось запустить Python (${PYTHON}): ${e.message}` })
    })
    p.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ ok: false, items: [], error: err.trim().slice(-500) || 'Пустой ответ коннектора' })
      }
    })
  })
}

registerTool(
  {
    name: 'search_tenders',
    description:
      'Ищет опубликованные закупки на zakup.sk.kz: предмет «товар», способ «запрос ценовых предложений». ' +
      'Открывает портал в браузере и возвращает список объявлений или ошибку портала.',
    input_schema: {
      type: 'object',
      properties: {
        min_price: { type: 'number', description: 'Минимальная сумма в тенге (по умолчанию 1500000)' },
        max_price: { type: 'number', description: 'Максимальная сумма в тенге (по умолчанию 5000000)' },
      },
      required: [],
    },
  },
  async input => {
    const res = await fetchTenders({
      min: Number(input?.min_price) >= 0 && input?.min_price !== undefined ? Number(input.min_price) : TENDERS.min,
      max: Number(input?.max_price) > 0 ? Number(input.max_price) : TENDERS.max,
    })
    const items = (res.items || []).map(i => ({
      number: i.number,
      name: i.nameRu,
      sum_tg: i.sumTruNoNds,
      accept_until: i.acceptanceEndDateTime,
    }))
    return JSON.stringify({ ok: res.ok, error: res.error, count: items.length, items })
  },
)

// ---- Автопоиск и рассылка закупок ------------------------------------------
const STATE_FILE = path.join(ROOT, 'bot', '.state', 'tenders-seen.json')

function loadSeen() {
  try {
    return new Set(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')).ids.map(String))
  } catch {
    return null // файла нет: это первый запуск
  }
}

function saveSeen(set) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  fs.writeFileSync(STATE_FILE, JSON.stringify({ ids: [...set] }))
}

const fmtSum = n => `${Math.round(n).toLocaleString('ru-RU').replace(/\s/g, ' ')} тг`
function fmtDate(iso) {
  const d = new Date(iso)
  if (isNaN(d)) return '—'
  try {
    return d.toLocaleDateString('ru-RU', { timeZone: 'Asia/Almaty' })
  } catch {
    return d.toLocaleDateString('ru-RU')
  }
}

async function sendTenders(chatId, header, items) {
  await sendText(chatId, header, 'tenders')
  for (let i = 0; i < items.length; i += 8) {
    const text = items
      .slice(i, i + 8)
      .map((t, k) => {
        const head = `${i + k + 1}. ${t.nameRu}${t.source === 'goszakup' ? ' [госзакупки]' : ''}`
        const line = `№${t.number} · ${t.sumTruNoNds != null ? fmtSum(t.sumTruNoNds) : '—'} · приём до ${fmtDate(t.acceptanceEndDateTime)}`
        return t.source === 'goszakup' ? `${head}\n${line}${t.customer ? `\n${t.customer}` : ''}\n${t.url}` : `${head}\n${line}`
      })
      .join('\n\n')
    await sendText(chatId, text, 'tenders')
  }
}

// ---- Подробности закупки: точный товар и техническая спецификация -----------
// Запускает tenders/zakup_details.py: он открывает карточку закупки, читает лоты и скачивает PDF спецификаций.
const SPECS_DIR = path.join(ROOT, 'bot', '.state', 'specs')
const DETAILS_MAX = Number(process.env.TENDERS_DETAILS_MAX ?? 10) // сколько закупок за раз разбирать подробно
const LOTS_FULL = Number(process.env.TENDERS_LOTS_FULL ?? 3) // у скольких лотов закупки показывать спецификацию текстом
const PDF_MAX = Number(process.env.TENDERS_PDF_MAX ?? 5) // сколько PDF слать на закупку

//   TENDERS_PORTAL_TIMEOUT=120   сколько секунд ждать ответ портала zakup.sk.kz (на слабом сервере 45 мало)
const PORTAL_TIMEOUT = Number(process.env.TENDERS_PORTAL_TIMEOUT ?? 120)
function runDetails(script, ids, perTenderMs) {
  return new Promise(resolve => {
    const args = [path.join(ROOT, 'tenders', script), '--ids', ids.join(','), '--out-dir', SPECS_DIR]
    if (script === 'zakup_details.py') args.push('--timeout', String(PORTAL_TIMEOUT))
    if (process.env.TENDERS_HEADED === '1') args.push('--headed')
    const p = spawn(PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill(), perTenderMs * Math.max(2, ids.length))
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => {
      clearTimeout(timer)
      resolve({ ok: false, tenders: [], error: `Не удалось запустить Python (${PYTHON}): ${e.message}` })
    })
    p.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ ok: false, tenders: [], error: err.trim().slice(-500) || 'Пустой ответ коннектора' })
      }
    })
  })
}

// Номера госзакупок (goszakup.gov.kz) бот запоминает при списке как «gz:номер»; 8-значные номера считаем госзакупками.
const isGz = id => String(id).startsWith('gz:') || /^\d{8}$/.test(String(id)) || !!loadSeen()?.has(`gz:${id}`)
const bareId = id => String(id).replace(/^gz:/, '')

// Подробности: Самрук-Қазына через браузер, госзакупки обычными запросами. Результаты объединяются.
async function fetchDetailsRaw(ids) {
  const gz = ids.filter(isGz).map(bareId)
  const sk = ids.filter(i => !isGz(i)).map(bareId)
  const parts = await Promise.all([
    sk.length ? runDetails('zakup_details.py', sk, PORTAL_TIMEOUT * 1000 + 60000) : null,
    gz.length ? runDetails('goszakup_details.py', gz, 240000) : null,
  ])
  const done = parts.filter(Boolean)
  return {
    ok: done.some(x => x.ok),
    error: done.map(x => x.error).filter(Boolean).join('; ') || null,
    tenders: done.flatMap(x => x.tenders || []),
  }
}

// Оставляет в тексте спецификации раздел «Описание и требуемые … характеристики».
function specSection(text) {
  if (!text) return ''
  const m = text.search(/\n\s*2\.\s*Описание и требуемые/)
  return (m >= 0 ? text.slice(m) : text).replace(/\n{2,}/g, '\n').trim()
}

// Текст по закупке без ИИ: что именно нужно и какие требования.
function describeTender(t) {
  const lines = [
    `📦 №${t.number} · ${t.name || ''}`,
    `Заказчик: ${t.customer || '—'}`,
    `Сумма: ${t.sum != null ? fmtSum(t.sum) : '—'} · приём до ${fmtDate(t.accept_until)}`,
  ]
  if (t.url) lines.push(`Страница закупки: ${t.url}`)
  const contacts = [t.customer_phone, t.customer_email].filter(Boolean).join(', ')
  if (contacts) lines.push(`Контакты: ${contacts}`)
  const lots = t.lots || []
  if (lots.length > LOTS_FULL) lines.push('', `Лотов: ${t.lots_total || lots.length}. Подробно разобраны первые ${LOTS_FULL}, остальные списком ниже.`)
  if (t.lots_warning) lines.push(`⚠ ${t.lots_warning}`)
  for (const [i, l] of lots.entries()) {
    if (i >= LOTS_FULL) {
      const prod = l.exact_product?.length ? l.exact_product.map(x => x.trim()).join('; ') : l.name
      lines.push(`${i + 1}. (${l.number}) ${prod} — ${l.quantity ?? '—'} ${l.unit || ''} · ${l.sum != null ? fmtSum(l.sum) : '—'}`)
      continue
    }
    lines.push('', `— Лот ${i + 1} (${l.number}): ${l.name || ''}`)
    lines.push(`ТОЧНЫЙ ТОВАР: ${l.exact_product?.length ? l.exact_product.map(x => x.trim()).join('; ') : [l.name, l.brief].filter(Boolean).join(', ')}`)
    if (l.oktru_category) lines.push(`Категория ОКТРУ: ${l.oktru_category}`)
    lines.push(`Количество: ${l.quantity ?? '—'} ${l.unit || ''} · цена за ед. ${l.price_per_unit != null ? fmtSum(l.price_per_unit) : '—'} · всего ${l.sum != null ? fmtSum(l.sum) : '—'}`)
    if (l.delivery) lines.push(`Доставка: ${l.delivery}${l.duration ? ` (срок: ${l.duration})` : ''}`)
    const spec = specSection(l.spec_text)
    if (l.digest_lines?.length) lines.push('', 'Разбор спецификации (по правилам, без ИИ):', ...l.digest_lines)
    else if (spec) lines.push('', 'Техническая спецификация:', spec.slice(0, 1800) + (spec.length > 1800 ? '\n… (полный текст в PDF)' : ''))
    else if (!l.spec_pdf) lines.push('Техническая спецификация: не удалось получить' + (l.spec_error ? ` (${l.spec_error})` : ''))
  }
  const docs = (t.documents || []).filter(d => d.name)
  if (t.url && docs.length) {
    lines.push('', 'Документация закупки:')
    for (const d of docs) lines.push(`• ${d.name}${d.error ? ` (не скачан: ${d.error})` : ''}`)
    const dig = docs.find(d => d.digest_lines?.length && !(t.lots || []).some(l => l.digest_lines?.length))
    if (dig) lines.push('', `Разбор документа «${dig.name}» (по правилам, без ИИ):`, ...dig.digest_lines)
  }
  for (const w of t.warnings || []) lines.push(`⚠ ${w}`)
  return lines.join('\n')
}

// Агент «Спецификации»: читает спецификацию каждого лота и определяет, какой именно товар нужен.
// Нужен ключ Anthropic (ANTHROPIC_API_KEY). Режим расходов задаёт TENDERS_AI:
//   demand (по умолчанию) — ИИ работает только по команде /tender номер, auto — ещё и по каждой новой закупке, off — выключен.
// AGENT_MODEL выбирает модель (дешевле: claude-haiku-5-5). TENDERS_AI_LOTS — сколько лотов разбирать (3).
const AI_MODE = (process.env.TENDERS_AI || 'demand').toLowerCase()
const AI_LOTS = Number(process.env.TENDERS_AI_LOTS ?? 3)

const LOT_TOOL = {
  name: 'lot_analysis',
  description: 'Результат разбора лотов закупки по их спецификациям.',
  input_schema: {
    type: 'object',
    properties: {
      lots: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            lot: { type: 'string', description: 'Номер лота' },
            product: { type: 'string', description: 'Какой именно товар нужен: тип, марка или модель если указаны, главные параметры' },
            key_params: { type: 'array', items: { type: 'string' }, description: 'Обязательные параметры и стандарты, кратко (до 8 пунктов)' },
            analogs: { type: 'string', description: 'Допускаются ли аналоги и на каких условиях; если не указано, так и написать' },
            checks: { type: 'array', items: { type: 'string' }, description: 'Что проверить при поставке: сертификаты, гарантия, срок, упаковка, комплектность (до 5 пунктов)' },
            search_query: { type: 'string', description: 'Короткий запрос (3–8 слов) для поиска этого товара в интернет-магазине, с главным параметром' },
            search_query_en: { type: 'string', description: 'Тот же запрос по-английски, как его ищут на международных площадках (Alibaba, AliExpress)' },
            search_query_zh: { type: 'string', description: 'Тот же запрос по-китайски (упрощённые иероглифы), для Taobao и китайских поставщиков' },
          },
          required: ['lot', 'product', 'key_params', 'analogs', 'checks', 'search_query', 'search_query_en', 'search_query_zh'],
        },
      },
    },
    required: ['lots'],
  },
}

// Возвращает { text, queries } или null. queries: номер лота -> запрос для поиска цен.
async function analyzeLots(t) {
  if (!ANTHROPIC_KEY) return null
  const lots = (t.lots || []).slice(0, AI_LOTS).filter(l => l.spec_text || l.exact_product?.length)
  if (!lots.length) return null
  const payload = lots.map(l => ({
    lot: String(l.number),
    name: l.name,
    product_from_portal: l.exact_product,
    quantity: `${l.quantity} ${l.unit || ''}`,
    spec: specSection(l.spec_text).slice(0, 5000),
  }))
  try {
    const res = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 2000,
        system:
          'Ты агент «Спецификации» в команде поставщика. По данным закупки определи ТОЧНЫЙ товар, который нужен заказчику, для каждого лота. ' +
          'Опирайся только на текст спецификации и данные портала. Ничего не выдумывай: если марка, модель или условие не указаны, так и напиши. ' +
          'Пиши по-русски кратко. Запрос для поиска делай коротким и с главным параметром, без слов «ГОСТ» и без лишних уточнений.',
        tools: [LOT_TOOL],
        tool_choice: { type: 'tool', name: 'lot_analysis' },
        messages: [{ role: 'user', content: `Закупка: ${t.name}\n${JSON.stringify(payload)}` }],
      }),
    })
    if (!res.ok) throw new Error(`Anthropic ${res.status}`)
    const data = await res.json()
    const out = data.content.find(b => b.type === 'tool_use')?.input?.lots
    if (!Array.isArray(out) || !out.length) throw new Error('пустой ответ модели')
    const queries = {}
    const intl = {}
    const blocks = out.map(r => {
      if (r.search_query) queries[String(r.lot)] = String(r.search_query).trim()
      intl[String(r.lot)] = { en: String(r.search_query_en || '').trim(), zh: String(r.search_query_zh || '').trim() }
      const list = (a, label) => (a?.length ? `${label}: ${a.join('; ')}` : '')
      return [
        `Лот ${r.lot}: ${r.product}`,
        list(r.key_params, 'Параметры'),
        r.analogs ? `Аналоги: ${r.analogs}` : '',
        list(r.checks, 'Проверить'),
        r.search_query ? `Запрос для поиска цен: ${r.search_query}` : '',
      ].filter(Boolean).join('\n')
    })
    return { text: `🔎 Разбор агента «Спецификации»:\n\n${blocks.join('\n\n')}`, queries, intl }
  } catch (e) {
    console.error('[tenders] разбор лота не удался:', e.message)
    return { text: `Агент «Спецификации» не смог разобрать лоты: ${e.message}`, queries: {} }
  }
}

async function sendDocument(chatId, filePath, caption) {
  if (chatId === 'app') return void pushFeed('specs', caption || 'Файл', { name: path.basename(filePath), url: `/files/${encodeURIComponent(path.basename(filePath))}` })
  const via2 = String(chatId).match(/^t2:(.+)$/)
  const token = via2 && TENDERS_BOT_TOKEN ? TENDERS_BOT_TOKEN : TG_TOKEN
  const form = new FormData()
  form.append('chat_id', String(via2 ? via2[1] : chatId))
  if (caption) form.append('caption', caption.slice(0, 1000))
  form.append('document', new Blob([fs.readFileSync(filePath)], { type: 'application/pdf' }), path.basename(filePath))
  const res = await fetch(`${TG_BASE}/bot${token}/sendDocument`, { method: 'POST', body: form })
  const json = await res.json()
  if (!json.ok) throw new Error(`sendDocument: ${json.description}`)
}

// Лот закупки по номеру лота, записи «закупка-лот» или порядковому номеру (1, 2, …).
function findLot(t, want) {
  const lots = t.lots || []
  const w = String(want)
  return lots.find(l => String(l.number) === w || String(l.number) === `${bareId(t.id)}-${w}`) || lots[Number(w) - 1] || null
}

// Присылает одну разобранную закупку: описание, разбор ИИ, цены и PDF спецификаций.
async function sendOneTender(targets, t, useAi = false, { analysis: an = null, prices: pr = null, extra = '' } = {}) {
  const analysis = an || (useAi && ANTHROPIC_KEY && AI_MODE !== 'off' ? await track('specs', 'ИИ разбирает лот', analyzeLots(t)) : null)
  const prices = pr || (await lotPriceBlocks(t, analysis?.queries, analysis?.intl))
  for (const id of targets) {
    if (extra) await sendText(id, extra, 'prices').catch(() => {})
    await sendText(id, describeTender(t), 'specs').catch(e => console.error('[tenders]', e.message))
    if (analysis?.text) await sendText(id, analysis.text, 'specs').catch(() => {})
    else if (useAi && (!ANTHROPIC_KEY || AI_MODE === 'off')) await sendText(id, 'Разбор агента «Спецификации» выключен: не задан ключ ANTHROPIC_API_KEY (или TENDERS_AI=off).', 'specs').catch(() => {})
    for (const pb of prices) await sendText(id, pb, 'prices').catch(() => {})
    const files = [...new Set([...(t.lots || []).map(l => l.spec_pdf), ...(t.documents || []).map(d => d.path)].filter(Boolean))].slice(0, PDF_MAX)
    for (const f of files) await sendDocument(id, f, `Документ закупки №${t.number}`).catch(e => console.error('[tenders]', e.message))
  }
}

// Разбирает закупки подробно и шлёт каждому получателю: описание, спецификацию и PDF.
async function sendDetails(targets, ids, { ai: useAi = false, lot: lotSel = null } = {}) {
  if (!ids.length) return
  const list = ids.slice(0, DETAILS_MAX)
  const res = await fetchDetails(list)
  if (!res.ok) {
    console.error('[tenders] подробности:', res.error)
    for (const id of targets) await sendText(id, `Не удалось получить подробности закупок: ${res.error}`, 'specs').catch(() => {})
    return
  }
  for (const t of res.tenders) {
    if (!t.ok) {
      for (const id of targets) await sendText(id, `№${t.id}: подробности недоступны (${t.error})`, 'specs').catch(() => {})
      continue
    }
    if (lotSel) {
      // Один лот: по номеру лота из карточки, по записи «закупка-лот» или по порядковому номеру в списке лотов.
      const lots = t.lots || []
      const want = String(lotSel)
      const found = findLot(t, want)
      if (!found) {
        const list = lots.slice(0, 30).map((l, i) => `${i + 1}) лот ${l.number}: ${l.exact_product?.[0]?.trim() || l.name}`).join('\n')
        for (const id of targets) await sendText(id, `В закупке №${t.number || t.id} нет лота «${want}». Лоты закупки:\n${list || 'не удалось прочитать лоты'}\nПример: /price ${bareId(t.id)} 2`, 'prices').catch(() => {})
        continue
      }
      const idx = lots.indexOf(found) + 1
      for (const id of targets) await sendText(id, `Выбран лот ${idx} из ${lots.length} (${found.number}): ${found.exact_product?.[0]?.trim() || found.name}`, 'prices').catch(() => {})
      await sendOneTender(targets, { ...t, lots: [found], lots_total: 1 }, useAi)
      continue
    }
    await sendOneTender(targets, t, useAi)
  }
  if (ids.length > list.length) {
    const rest = ids.length - list.length
    for (const id of targets) await sendText(id, `Ещё ${rest} закупок не разобраны подробно. Пришлите /tender <номер>, чтобы получить спецификацию нужной.`, 'specs').catch(() => {})
  }
}

// ---- Цены на товар и маржа ------------------------------------------------------
// tenders/prices.py ищет товар на Satu.kz; бот считает маржу относительно цены заказчика.
//   TENDERS_PRICES=0         выключить поиск цен
//   TENDER_TAX_PERCENT=3     налог, % от выручки (уточните у бухгалтера: зависит от режима ИП)
//   TENDER_EXTRA_PERCENT=5   доставка и прочие расходы, % от выручки
//   TENDERS_PRICE_LOTS=5     для скольких лотов закупки искать цены
const TAX = Number(process.env.TENDER_TAX_PERCENT ?? 3) / 100
const EXTRA = Number(process.env.TENDER_EXTRA_PERCENT ?? 5) / 100
const PRICE_LOTS = Number(process.env.TENDERS_PRICE_LOTS ?? 5)

function fetchPricesRaw(queries) {
  return new Promise(resolve => {
    const args = [path.join(ROOT, 'tenders', 'prices.py')]
    for (const q of queries) args.push('--query', q)
    if (process.env.TENDERS_HEADED === '1') args.push('--headed')
    const p = spawn(PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill(), 60000 * Math.max(2, queries.length))
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => {
      clearTimeout(timer)
      resolve({ ok: false, results: [], error: `Не удалось запустить Python (${PYTHON}): ${e.message}` })
    })
    p.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ ok: false, results: [], error: err.trim().slice(-300) || 'Пустой ответ' })
      }
    })
  })
}

const median = a => {
  const s = [...a].sort((x, y) => x - y)
  const m = Math.floor(s.length / 2)
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// Запрос для поиска цен: точное название товара из лота.
const priceQuery = l => (l.exact_product?.length ? l.exact_product[0] : [l.name, l.brief].filter(Boolean).join(' ')).trim()

// ---- Сверка найденных товаров с ТЗ лота (нужен ANTHROPIC_API_KEY) -------------------------
const FIT_TOOL = {
  name: 'offer_fit',
  description: 'Соответствие найденных товаров требованиям лота.',
  input_schema: {
    type: 'object',
    properties: {
      offers: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            i: { type: 'integer', description: 'Номер товара из списка' },
            fit: { type: 'string', enum: ['yes', 'maybe', 'no'], description: 'yes: по названию соответствует требованиям; maybe: часть параметров не видна, нужно проверить; no: не тот товар или не подходит по главному параметру' },
            why: { type: 'string', description: 'Кратко почему (до 12 слов), например «объём 3 л вместо 2 л» или «не указан материал»' },
          },
          required: ['i', 'fit', 'why'],
        },
      },
    },
    required: ['offers'],
  },
}

// Возвращает { offers: [...с полями fit, fit_why], error? }. Без ключа ИИ товары не меняются.
async function fitOffers(lot, offers) {
  if (!ANTHROPIC_KEY || AI_MODE === 'off' || !offers.length) return { offers }
  const cand = offers.filter(o => o.relevance >= 0.4).slice(0, 15)
  if (!cand.length) return { offers }
  const req = [lot.exact_product?.join('; ') || lot.name, specSection(lot.spec_text).slice(0, 3500), (lot.digest_lines || []).join('\n').slice(0, 1500)].filter(Boolean).join('\n\n')
  try {
    const res = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ANTHROPIC_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1500,
        system:
          'Ты проверяешь, подходят ли найденные в магазинах товары под техническую спецификацию лота госзакупки. ' +
          'Суди только по требованиям лота и названию товара. Если в названии нет данных по важному параметру, ставь maybe, а не yes. ' +
          'Если явно не тот товар, другой объём, мощность или размер, ставь no. Ничего не выдумывай.',
        tools: [FIT_TOOL],
        tool_choice: { type: 'tool', name: 'offer_fit' },
        messages: [{ role: 'user', content: `Требования лота:\n${req}\n\nНайденные товары:\n${cand.map((o, i) => `${i}) ${o.name} — ${fmtSum(o.price)} [${o.source || 'магазин'}]`).join('\n')}` }],
      }),
    })
    if (!res.ok) throw new Error(`Anthropic ${res.status}${res.status === 401 ? ' (ключ не подходит: создайте API-ключ sk-ant-api03-… в console.anthropic.com)' : ''}`)
    const data = await res.json()
    const verdicts = data.content.find(b => b.type === 'tool_use')?.input?.offers
    if (!Array.isArray(verdicts)) throw new Error('пустой ответ модели')
    const out = []
    for (const v of verdicts) {
      const o = cand[v.i]
      if (!o || v.fit === 'no') continue
      // yes считаем точным совпадением, maybe остаётся «похожим»
      out.push({ ...o, fit: v.fit, fit_why: v.why, relevance: v.fit === 'yes' ? Math.max(o.relevance, 0.99) : Math.min(o.relevance, 0.7) })
    }
    return { offers: out.sort((a, b) => a.price - b.price), dropped: cand.length - out.length }
  } catch (e) {
    console.error('[tenders] сверка с ТЗ не удалась:', e.message)
    return { offers, error: e.message }
  }
}

// Предложения магазина -> статистика цен. Сначала точные совпадения; если их нет, похожие (approx).
function cleanOffers(res) {
  const similar = (res?.offers || []).filter(o => o.relevance >= 0.6)
  const exact = similar.filter(o => o.relevance >= 0.99)
  const rel = exact.length ? exact : similar
  if (!rel.length) return null
  // Отсекаем явные ошибки в данных магазина (цена в разы ниже или выше типичной).
  const med0 = median(rel.map(o => o.price))
  const clean = rel.length >= 3 ? rel.filter(o => o.price >= med0 * 0.2 && o.price <= med0 * 5) : rel
  const prices = clean.map(o => o.price)
  return { clean, approx: !exact.length, dropped: rel.length - clean.length, min: Math.min(...prices), med: median(prices), max: Math.max(...prices) }
}

// Считает маржу и возвращает текст по лоту. res — результат prices.py по этому лоту.
function priceBlock(lot, res) {
  if (!res) return ''
  if (!res.ok) return `💰 Цены: не удалось получить (${res.error || 'нет данных'})`
  const st = cleanOffers(res)
  if (!st) return `💰 Цены (Satu.kz + Google Покупки) по запросу «${res.used_query}»: подходящих товаров не найдено. Нужен ручной поиск или уточнение модели.`
  const { clean, approx, dropped, min, med, max } = st
  const lines = [
    `💰 Цены (Satu.kz + Google Покупки) по запросу «${res.used_query}»: ${approx ? 'ПОХОЖИХ товаров' : 'точных совпадений'}: ${clean.length}${dropped ? ` (отброшено подозрительных цен: ${dropped})` : ''}`,
    `Мин ${fmtSum(min)} · медиана ${fmtSum(med)} · макс ${fmtSum(max)} за единицу`,
    'Дешевле всего:',
    ...clean.slice(0, 3).map((o, i) => `${i + 1}) ${o.name} — ${fmtSum(o.price)}${o.price_from ? ' (от)' : ''}${o.orig_price ? ` (${o.orig_price} по курсу)` : ''} [${o.source || 'магазин'}]${o.fit === 'yes' ? ' ✓' : o.fit === 'maybe' ? ' ?' : ''}${o.fit_why ? ` — ${o.fit_why}` : ''}${o.in_stock ? '' : ' (под заказ)'}\n   ${o.url}`),
  ]
  if (approx) lines.push('⚠ Точного совпадения с названием из закупки нет: показаны похожие товары (объём, мощность и модель могут отличаться от спецификации). Маржа ориентировочная, сверьте параметры с PDF.')
  else if (clean.length < 3) lines.push('⚠ Мало предложений, оценка приблизительная.')
  if (!clean.some(o => o.fit)) lines.push('Поиск идёт по названию товара и не сверяет все параметры спецификации (для сверки с ТЗ нужен ключ ИИ), проверьте соответствие по ссылке.')
  else lines.push('Соответствие ТЗ оценено ИИ только по названию товара: параметры, которых в названии нет, проверьте на странице товара.')
  const rev = lot.price_per_unit
  if (typeof rev === 'number' && rev > 0) {
    const qty = Number(lot.quantity) || 1
    lines.push('', `📊 Маржа (цена заказчика ${fmtSum(rev)} за ед.; налог ${Math.round(TAX * 100)}% + прочее ${Math.round(EXTRA * 100)}%):`)
    for (const [label, cost] of [['при закупке по минимальной цене', min], ['при закупке по медианной цене', med]]) {
      const profit = rev * (1 - TAX - EXTRA) - cost
      const pct = (profit / rev) * 100
      const mark = pct >= 15 ? '✅' : pct >= 0 ? '⚠' : '❌'
      lines.push(`${mark} ${label}: ${profit >= 0 ? '+' : '−'}${fmtSum(Math.abs(profit))}/ед. (${pct.toFixed(1)}%), на ${qty} шт.: ${profit >= 0 ? '+' : '−'}${fmtSum(Math.abs(profit * qty))}`)
    }
    lines.push('Проверьте: цены в магазине обычно с НДС, сумма закупки заказчика указана без НДС; доставка и гарантия не учтены.')
  }
  return lines.join('\n')
}

// Ссылки на международные площадки (в т.ч. китайские). Цены оттуда автоматически не читаются:
// у площадок нет открытого доступа, а защиту мы не обходим. Ссылки открывают готовый поиск.
function intlLinks(ru, intl) {
  const en = intl?.en || ''
  const zh = intl?.zh || ''
  const q = encodeURIComponent(en || ru)
  const lines = [
    `🌍 Искать за рубежом${en ? ` («${en}»${zh ? `, «${zh}»` : ''})` : ' (запрос на русском: для точного поиска нужен ключ ИИ, он переведёт название)'}:`,
    `• Alibaba: https://www.alibaba.com/trade/search?SearchText=${q}`,
    `• AliExpress: https://aliexpress.com/wholesale?SearchText=${q}`,
    `• Google Покупки: https://www.google.com/search?tbm=shop&q=${q}`,
  ]
  if (zh) lines.push(`• Taobao: https://s.taobao.com/search?q=${encodeURIComponent(zh)}`)
  lines.push('Сравните цену с учётом доставки, пошлины, НДС и сертификатов: этого в расчёт маржи выше не входит.')
  return lines.join('\n')
}

// Для лотов закупки ищет цены и возвращает тексты (по одному на лот).
async function lotPriceBlocks(t, aiQueries = {}, intl = {}) {
  if (process.env.TENDERS_PRICES === '0') return []
  const lots = (t.lots || []).slice(0, PRICE_LOTS)
  if (!lots.length) return []
  const queryFor = l => aiQueries[String(l.number)] || priceQuery(l)
  const res = await fetchPrices(lots.map(queryFor))
  if (!res.ok && !(res.results || []).length) return [`💰 Цены: не удалось получить (${res.error})`]
  const notes = []
  for (const [i, l] of lots.entries()) {
    const r = res.results?.[i]
    if (!r?.ok || !r.offers?.length) { notes.push(''); continue }
    const f = await track('specs', 'Сверяю товары с ТЗ', fitOffers(l, r.offers))
    r.offers = f.offers
    notes.push(f.error ? `⚠ Сверка с ТЗ не выполнена: ${f.error}` : ANTHROPIC_KEY && AI_MODE !== 'off' ? `🧪 Сверка с ТЗ лота (ИИ): убрано не подходящих товаров ${f.dropped ?? 0}. Отметки: ✓ подходит по названию, ? часть параметров не видна.` : '')
  }
  return lots.map((l, i) => `Лот ${l.number}: ${l.exact_product?.[0]?.trim() || l.name}\n${priceBlock(l, res.results?.[i])}${notes[i] ? `\n${notes[i]}` : ''}\n\n${intlLinks(queryFor(l), intl[String(l.number)])}`)
}

// ---- Отбор по марже и сроку -----------------------------------------------------
//   TENDERS_MIN_MARGIN=40      минимальная маржа закупки, % (считается по медианной цене в магазине)
//   TENDERS_MIN_DAYS=3         до конца приёма заявок должно остаться не меньше стольких суток
const MIN_MARGIN = Number(process.env.TENDERS_MIN_MARGIN ?? 40)
const MIN_DAYS = Number(process.env.TENDERS_MIN_DAYS ?? 3)
const SCREEN_BATCH = 4 // сколько закупок читать за один запуск браузера

// Хватает ли времени на подачу заявки (если даты нет, не отбрасываем).
function enoughTime(item) {
  const end = new Date(item.acceptanceEndDateTime).getTime()
  return isNaN(end) || end - Date.now() >= MIN_DAYS * 86400000
}

// Маржа закупки по лотам, для которых нашлись цены: прибыль / выручка (по медианной и минимальной цене).
function evaluateTender(t, res) {
  let rev = 0, profMed = 0, profMin = 0, covered = 0, exactAll = true, found = 0
  const lots = (t.lots || []).slice(0, PRICE_LOTS)
  lots.forEach((l, i) => {
    const st = cleanOffers(res?.results?.[i])
    const price = l.price_per_unit
    if (!st || !(price > 0)) return
    const qty = Number(l.quantity) || 1
    found++
    rev += price * qty
    profMed += (price * (1 - TAX - EXTRA) - st.med) * qty
    profMin += (price * (1 - TAX - EXTRA) - st.min) * qty
    covered += price * qty
    if (st.approx) exactAll = false
  })
  const total = Number(t.sum) || rev
  const coverage = total > 0 ? covered / total : 0
  return {
    found, exactAll, coverage,
    pctMed: rev ? (profMed / rev) * 100 : null,
    pctMin: rev ? (profMin / rev) * 100 : null,
    profitMed: profMed,
  }
}

// Разбирает закупки и делит на: прошли порог / проверить вручную / не прошли.
async function screenTenders(items) {
  const out = { pass: [], check: [], fail: [] }
  const ids = items.map(i => String(i.id))
  for (let i = 0; i < ids.length; i += SCREEN_BATCH) {
    const det = await fetchDetails(ids.slice(i, i + SCREEN_BATCH))
    if (!det.ok) {
      console.error('[tenders] отбор:', det.error)
      for (const id of ids.slice(i, i + SCREEN_BATCH)) out.check.push({ t: { id, number: id, name: '' }, why: `подробности недоступны (${det.error})` })
      continue
    }
    for (const t of det.tenders) {
      if (!t.ok) { out.check.push({ t, why: `подробности недоступны (${t.error})` }); continue }
      const res = process.env.TENDERS_PRICES === '0' ? null : await fetchPrices((t.lots || []).slice(0, PRICE_LOTS).map(priceQuery))
      const ev = evaluateTender(t, res)
      const row = { t, ev, res }
      if (ev.found === 0 || ev.pctMed == null) out.check.push({ ...row, why: 'цены в магазине не найдены' })
      else if (ev.coverage < 0.5) out.check.push({ ...row, why: `цены найдены только для ${Math.round(ev.coverage * 100)}% суммы закупки` })
      else if (ev.pctMed < -50) out.check.push({ ...row, why: 'цены в магазине несопоставимы с закупкой (другая единица или другой товар), расчёт ненадёжен' })
      else if (ev.pctMed >= MIN_MARGIN && ev.exactAll) out.pass.push(row)
      else if (ev.pctMed >= MIN_MARGIN) out.check.push({ ...row, why: 'маржа высокая, но товары в магазине только похожие, не точные' })
      else out.fail.push(row)
    }
  }
  const byProfit = (a, b) => (b.ev?.profitMed ?? 0) - (a.ev?.profitMed ?? 0)
  out.pass.sort(byProfit)
  out.check.sort(byProfit)
  out.fail.sort(byProfit)
  return out
}

const lineOf = r => `№${r.t.number} · ${r.t.name || ''} · ${r.t.sum != null ? fmtSum(r.t.sum) : '—'} · приём до ${fmtDate(r.t.accept_until)}`

// Госзакупки (goszakup.gov.kz): второй источник. GOSZAKUP=0 выключает, GOSZAKUP_PAGES=3 — сколько страниц читать.
function fetchGoszakupRaw({ min = TENDERS.min, max = TENDERS.max } = {}) {
  return new Promise(resolve => {
    const pages = Number(process.env.GOSZAKUP_PAGES ?? 3)
    const args = [path.join(ROOT, 'tenders', 'goszakup.py'), '--price', String(max), '--min-price', String(min), '--pages', String(pages)]
    if (process.env.TENDERS_HEADED === '1') args.push('--headed')
    const p = spawn(PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill(), 170000 * Math.max(2, pages)) // сайт бывает очень медленным
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => {
      clearTimeout(timer)
      resolve({ ok: false, items: [], error: `Не удалось запустить Python (${PYTHON}): ${e.message}` })
    })
    p.on('close', () => {
      clearTimeout(timer)
      try {
        resolve(JSON.parse(out))
      } catch {
        resolve({ ok: false, items: [], error: err.trim().slice(-300) || 'Пустой ответ коннектора' })
      }
    })
  })
}

// Обёртки: пока работает коннектор, сотрудник в приложении «AI-офис» сидит за компьютером.
const fetchTenders = o => track('tenders', 'Ищу закупки на портале', fetchTendersRaw(o))
const fetchGoszakup = o => track('tenders', 'Ищу на госзакупках', fetchGoszakupRaw(o))
const fetchDetails = ids => track('specs', `Читаю спецификацию №${ids.join(', ')}`.slice(0, 40), fetchDetailsRaw(ids))
const fetchPrices = qs => track('prices', 'Ищу цены и считаю маржу', fetchPricesRaw(qs))

let tendersBusy = false
let tendersFailures = 0
let gzFailures = 0

// all=false: слать только новые закупки (автопоиск); all=true: весь список (команда /tenders).
async function checkTenders(targets, { all = false, report = false, screen = false, limit = 0 } = {}) {
  if (tendersBusy) return
  tendersBusy = true
  try {
    // Оба источника опрашиваем одновременно: госзакупки бывают очень медленными.
    const [sk, gz] = await Promise.all([fetchTenders(), process.env.GOSZAKUP === '0' ? null : fetchGoszakup()])
    // Ошибки источников: сообщаем при /tenders сразу, при автопоиске после 3 неудач подряд.
    const problems = []
    const short = e => String(e || 'ошибка').replace(/ at https?:\S+/g, '').slice(0, 160)
    if (!sk.ok) problems.push(`zakup.sk.kz: ${short(sk.error)}`)
    if (gz && !gz.ok) problems.push(`goszakup.gov.kz: ${short(gz.error)}`)
    if (!sk.ok) tendersFailures++
    else tendersFailures = 0
    if (gz) gzFailures = gz.ok ? 0 : gzFailures + 1
    if (problems.length) console.error('[tenders]', problems.join(' | '))
    const failedOnce = (!sk.ok && tendersFailures === 3) || (gz && !gz.ok && gzFailures === 3)
    if (problems.length && (all || failedOnce)) {
      for (const id of targets) await sendText(id, `Не удалось получить закупки с части источников:\n${problems.join('\n')}`, 'tenders').catch(() => {})
    }
    if (!sk.ok && !(gz && gz.ok)) return

    const seen = loadSeen()
    const first = seen === null
    const okSk = sk.ok ? sk.items : []
    const okGz = gz && gz.ok ? gz.items : []
    saveSeen(new Set([...(seen || []), ...okSk.map(i => String(i.id)), ...okGz.map(i => String(i.id))]))

    // Отдельный список на каждый портал, по возрастанию суммы (с самых дешёвых, от нижней границы и выше).
    const byPrice = (a, b) => (a.sumTruNoNds ?? Infinity) - (b.sumTruNoNds ?? Infinity)
    const pick = list => (all || first || screen ? list : list.filter(i => !seen.has(String(i.id)))).sort(byPrice)
    const sections = []
    if (gz) sections.push({ title: '🏛 Госзакупки (goszakup.gov.kz)', items: pick(okGz), ok: gz.ok, details: false })
    sections.push({ title: '🏢 Самрук-Қазына (zakup.sk.kz)', items: pick(okSk), ok: sk.ok, details: true })

    const range = `от ${fmtSum(TENDERS.min)}${TENDERS.max > 0 ? ` до ${fmtSum(TENDERS.max)}` : ' и выше'}`
    const what = all ? 'найдено' : first ? 'первый список' : 'новых'
    const total = sections.reduce((n, x) => n + x.items.length, 0)

    if (!total) {
      if (all) for (const id of targets) await sendText(id, 'Подходящих закупок не найдено.', 'tenders').catch(() => {})
      else if (report) {
        const when = new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: TZ })
        for (const id of targets) await sendText(id, `Проверка ${when}: новых закупок нет (${range}).`, 'tenders').catch(() => {})
      }
      return
    }
    for (const sec of sections) {
      // Автопоиск: берём только закупки, до конца приёма которых осталось не меньше TENDERS_MIN_DAYS суток.
      const all0 = sec.items.length
      if (!all) sec.items = sec.items.filter(enoughTime)
      const tooLate = all0 - sec.items.length
      if (screen && limit > 0) sec.items = sec.items.slice(0, limit) // тестовый запуск: только первые N закупок
      if (!sec.items.length) {
        if (all || report) for (const id of targets) await sendText(id, `${sec.title}: ${sec.ok ? 'новых подходящих закупок нет' : 'источник не ответил'}${tooLate ? ` (пропущено со сроком менее ${MIN_DAYS} дн.: ${tooLate})` : ''}.`, 'tenders').catch(() => {})
        continue
      }
      // Команда /tenders (all): список целиком, без отбора.
      if (all) {
        const header = `${sec.title}: ${what} ${sec.items.length}. Товар, запрос ценовых предложений, ${range}. По возрастанию суммы.`
        for (const id of targets) await sendTenders(id, header, sec.items).catch(e => console.error('[tenders]', e.message))
        continue
      }
      // Самрук-Қазына в автопоиске: читаем спецификации, ищем цены, считаем маржу и присылаем только прошедшие порог.
      if (sec.details && process.env.TENDERS_DETAILS !== '0') {
        const sc = await screenTenders(sec.items)
        const head = `${sec.title}: просмотрено ${sec.items.length}. Маржа от ${MIN_MARGIN}% (по медианной цене Satu.kz), приём ещё минимум ${MIN_DAYS} дн.${tooLate ? ` Пропущено по сроку: ${tooLate}.` : ''}\n✅ прошли: ${sc.pass.length} · 🟡 проверить вручную: ${sc.check.length} · ⚪ не прошли: ${sc.fail.length}`
        for (const id of targets) await sendText(id, head, 'tenders').catch(() => {})
        for (const r of sc.pass) {
          const ev = r.ev
          const extra = `✅ МАРЖА ${ev.pctMed.toFixed(0)}% (по медианной цене), по минимальной ${ev.pctMin.toFixed(0)}%. Ориентировочная прибыль ${fmtSum(Math.round(ev.profitMed))}. Налог ${Math.round(TAX * 100)}% и прочее ${Math.round(EXTRA * 100)}% учтены.`
          await sendOneTender(targets, r.t, false, { prices: (r.t.lots || []).slice(0, PRICE_LOTS).map((l, i) => `Лот ${l.number}: ${l.exact_product?.[0]?.trim() || l.name}\n${priceBlock(l, r.res?.results?.[i])}`), extra })
        }
        if (sc.check.length) {
          const txt = '🟡 Проверить вручную (автоматически оценить не удалось):\n' + sc.check.map(r => `${lineOf(r)}\n   причина: ${r.why}${r.ev?.pctMed != null ? ` (маржа ~${r.ev.pctMed.toFixed(0)}%)` : ''}`).join('\n')
          for (const id of targets) await sendText(id, txt, 'tenders').catch(() => {})
        }
        if (sc.fail.length && targets.includes('app')) {
          await sendText('app', '⚪ Не прошли порог маржи:\n' + sc.fail.map(r => `${lineOf(r)} · маржа ~${r.ev.pctMed.toFixed(0)}%`).join('\n'), 'tenders').catch(() => {})
        }
        continue
      }
      // Госзакупки: подробностей и цен автоматически нет, маржу оценить нельзя. Присылаем список (после фильтра по сроку).
      const header = `${sec.title}: ${what} ${sec.items.length}. Товар, запрос ценовых предложений, ${range}. По возрастанию суммы.${sec.details ? '' : ' Маржа не оценивалась: пришлите /tender или откройте закупку.'}${tooLate ? ` Пропущено по сроку: ${tooLate}.` : ''}`
      for (const id of targets) await sendTenders(id, header, sec.items).catch(e => console.error('[tenders]', e.message))
    }
  } finally {
    tendersBusy = false
  }
}

// Расписание: TENDERS_TIMES=09:00,13:00 (по умолчанию), часовой пояс TENDERS_TZ=Asia/Almaty.
// TENDERS_NOTIFY_MINUTES=0 выключает автопоиск. TENDERS_RUN_ON_START=1 — ещё и проверка сразу при запуске.
const TZ = process.env.TENDERS_TZ || 'Asia/Almaty'
function nowInTz() {
  const f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const p = Object.fromEntries(f.formatToParts(new Date()).map(x => [x.type, x.value]))
  return { date: `${p.year}-${p.month}-${p.day}`, hm: `${p.hour}:${p.minute}` }
}

function startTenderSchedule() {
  const enabled = process.env.TENDERS_NOTIFY_MINUTES === undefined || Number(process.env.TENDERS_NOTIFY_MINUTES) > 0
  const times = (process.env.TENDERS_TIMES || '09:00,13:00')
    .split(',')
    .map(t => t.trim())
    .filter(t => /^\d{1,2}:\d{2}$/.test(t))
    .map(t => t.padStart(5, '0'))
  let targets = (process.env.TENDERS_CHAT_IDS || ALLOWED.join(',')).split(',').map(s => s.trim()).filter(Boolean)
  if (TENDERS_BOT_TOKEN) targets = targets.map(id => `t2:${id}`) // рассылка идёт через отдельный бот
  if (process.env.APP_KEY) targets.push('app') // командный пункт приложения «AI-офис»
  if (!enabled || !times.length) return console.log('[tenders] автопоиск выключен')
  if (!targets.length) return console.warn('[tenders] автопоиск выключен: задайте ALLOWED_CHAT_IDS или TENDERS_CHAT_IDS')
  console.log(`[tenders] автопоиск в ${times.join(' и ')} (${TZ}), получателей: ${targets.length}${TENDERS_BOT_TOKEN ? ', через отдельный бот' : ''}`)
  const done = new Set()
  setInterval(() => {
    const n = nowInTz()
    const key = `${n.date} ${n.hm}`
    if (times.includes(n.hm) && !done.has(key)) {
      done.add(key)
      checkTenders(targets, { report: true })
    }
  }, 20000)
  if (process.env.TENDERS_RUN_ON_START === '1') setTimeout(() => checkTenders(targets, { report: true }), 5000)
}

// ---- Разбор PDF-файла: какой товар нужен --------------------------------------------------------
// PDF можно прислать боту в Telegram (документом, до 20 МБ) или загрузить кнопкой 📎 в AI-офисе.
// Агент «Спецификации» читает файл: определяет товар, достаёт требования и условия (по правилам, без ИИ), ищет цены на Satu.kz.
// Если задан ANTHROPIC_API_KEY, добавляется разбор ИИ (параметры, аналоги, что проверить, запрос для цен).
// В подписи можно указать цену заказчика за единицу для расчёта маржи: «| 130000».
function runDigest(file) {
  return new Promise(resolve => {
    const p = spawn(PYTHON, [path.join(ROOT, 'tenders', 'spec_digest.py'), file, '--lines'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    let err = ''
    const timer = setTimeout(() => p.kill(), 90000)
    p.stdout.on('data', d => (out += d))
    p.stderr.on('data', d => (err += d))
    p.on('error', e => { clearTimeout(timer); resolve({ ok: false, error: e.message }) })
    p.on('close', () => {
      clearTimeout(timer)
      try { resolve(JSON.parse(out)) } catch { resolve({ ok: false, error: err.trim().split('\n').slice(-1)[0] || 'не удалось прочитать PDF' }) }
    })
  })
}

async function processPdf(chatId, file, captionText, name = '') {
  const targets = chatId === 'app' ? ['app'] : [chatId, ...(process.env.APP_KEY ? ['app'] : [])]
  const say = async (text, agent = 'specs') => { for (const id of targets) await sendText(id, text, agent).catch(() => {}) }
  await say('Принял PDF. Читаю…')
  try {
    const result = await track('specs', 'Читаю PDF-файл', runDigest(file))
    if (!result.ok || !result.digest) return say(`Не удалось прочитать PDF: ${result.error || 'файл повреждён или это скан без текста'}. Если это скан (картинка), текст из него без распознавания не достать.`)
    const d = result.digest
    const s = d.summary || {}
    const product = (d.product || '').trim()
    const rev = Number(((captionText || '').match(/\|\s*([\d\s.,]+)/)?.[1] || '').replace(/[^\d.]/g, '')) || undefined
    const head = [
      `📄 Файл: ${name || path.basename(file)}${d.pages ? ` (${d.pages} стр.)` : ''}`,
      `ТОЧНЫЙ ТОВАР: ${product || 'не удалось определить по тексту, смотрите разбор ниже'}`,
      s.quantity ? `Количество: ${s.quantity} ${s.unit || ''}`.trim() : '',
      s.category ? `Категория ОКТРУ: ${s.category}` : '',
      '',
      ...(result.lines?.length ? ['Разбор спецификации (по правилам, без ИИ):', ...result.lines] : d.text ? ['Начало текста:', d.text.slice(0, 700)] : []),
    ].filter(x => x !== '')
    await say(head.join('\n'))

    // ИИ-разбор (если есть ключ): параметры, аналоги, проверки и запрос для поиска цен
    let query = product
    if (ANTHROPIC_KEY && AI_MODE !== 'off') {
      const pseudo = { name: name || 'PDF', lots: [{ number: '1', name: product, exact_product: product ? [product] : [], quantity: s.quantity || 1, unit: s.unit, spec_text: d.text || '' }] }
      const ai = await track('specs', 'ИИ разбирает файл', analyzeLots(pseudo))
      if (ai?.text) await say(ai.text)
      if (ai?.queries?.['1']) query = ai.queries['1']
    }

    // цены и маржа
    if (query && process.env.TENDERS_PRICES !== '0') {
      const res = await fetchPrices([query])
      await say(res.ok ? priceBlock({ price_per_unit: rev, quantity: Number(String(s.quantity || 1).replace(',', '.')) || 1 }, res.results?.[0]) : `💰 Цены: не удалось получить (${res.error})`, 'prices')
    }
  } catch (e) {
    console.error('[pdf]', e.message)
    await say(`Не удалось разобрать PDF: ${String(e.message).slice(0, 300)}`)
  }
}

// ---- Агент «Видеомонтаж»: рилс из присланного видео ---------------------------------------------
// Видео можно прислать боту в Telegram (до 20 МБ) или загрузить кнопкой 📎 в приложении AI-офис (до VIDEO_MAX_MB, 150).
// Подпись к видео: заголовок, «стиль: кино|тёплый|чб|резкий», «без субтитров», «без нарезки».
// Что делает: режет паузы в речи, вертикальный кадр 9:16, зум-акценты, резкая цветокоррекция, заголовок, субтитры по речи
// (субтитры только если задан STT_API_KEY). Платные ключи для монтажа не нужны.
const VIDEO_OUT = path.join(ROOT, 'bot', '.state', 'video-out')
const VIDEO_IN = path.join(ROOT, 'bot', '.state', 'video-in')
const ffmpegOk = ['ffmpeg', 'ffprobe'].every(t => !spawnSync(t, ['-version']).error)
if (!ffmpegOk) agents.video.task = 'ffmpeg не установлен'
else agents.video.status = 'idle'

// Старые файлы (старше 3 дней) удаляем, чтобы не заполнить диск.
function cleanOldVideos() {
  for (const dir of [VIDEO_IN, VIDEO_OUT]) {
    try {
      for (const f of fs.readdirSync(dir)) {
        const fp = path.join(dir, f)
        if (Date.now() - fs.statSync(fp).mtimeMs > 3 * 24 * 3600 * 1000) fs.rmSync(fp, { recursive: true, force: true })
      }
    } catch { /* папки ещё нет */ }
  }
}

let reelsChain = Promise.resolve() // монтаж идёт по одному: серверу не хватит памяти на несколько сразу

async function sendVideo(chatId, filePath, caption) {
  const via2 = String(chatId).match(/^t2:(.+)$/)
  const token = via2 && TENDERS_BOT_TOKEN ? TENDERS_BOT_TOKEN : TG_TOKEN
  const form = new FormData()
  form.append('chat_id', String(via2 ? via2[1] : chatId))
  if (caption) form.append('caption', caption.slice(0, 1000))
  form.append('supports_streaming', 'true')
  form.append('video', new Blob([fs.readFileSync(filePath)], { type: 'video/mp4' }), path.basename(filePath))
  const res = await fetch(`${TG_BASE}/bot${token}/sendVideo`, { method: 'POST', body: form })
  const json = await res.json()
  if (!json.ok) throw new Error(`sendVideo: ${json.description}`)
}

// Монтирует ролик из файла и отправляет результат туда, откуда пришло видео (и в командный пункт приложения).
function processVideo(chatId, file, captionText) {
  const job = reelsChain.then(async () => {
    const targets = chatId === 'app' ? ['app'] : [chatId, ...(process.env.APP_KEY ? ['app'] : [])]
    const say = async (text, f) => { for (const id of targets) await sendText(id, text, 'video').catch(() => {}); return f }
    if (!ffmpegOk) return say('Монтаж недоступен: на сервере не установлен ffmpeg.')
    const opts = parseCaption(captionText)
    await say(`Принял видео. Монтирую: ${opts.cuts ? 'режу паузы, ' : ''}вертикальный кадр 9:16, стиль «${({ sharp: 'резкий яркий', cinema: 'кино', warm: 'тёплый', bw: 'чёрно-белый' })[opts.style]}»${opts.title ? `, заголовок «${opts.title}»` : ''}. Это займёт 1–3 минуты…`)
    try {
      const { file: out, info } = await track('video', 'Монтирую рилс', makeReels(file, { ...opts, workDir: path.join(VIDEO_IN, `work_${Date.now()}`), out: path.join(VIDEO_OUT, `reels_${Date.now()}.mp4`) }))
      const text = describeResult(info)
      for (const id of targets) {
        if (id === 'app') pushFeed('video', text, { name: path.basename(out), url: `/files/${encodeURIComponent(path.basename(out))}` })
        else {
          await sendVideo(id, out, text).catch(async e => {
            console.error('[video]', e.message)
            await sendText(id, `${text}\nФайл не удалось отправить в Telegram (${e.message}). Он лежит в приложении AI-офис.`, 'video').catch(() => {})
          })
        }
      }
      if (chatId !== 'app' && process.env.APP_KEY) { /* в ленте приложения уже есть ссылка на файл */ }
    } catch (e) {
      console.error('[video]', e.message)
      await say(`Не удалось смонтировать видео: ${String(e.message).slice(0, 300)}`)
    } finally {
      cleanOldVideos()
    }
  })
  reelsChain = job.catch(() => {})
  return job
}

// Видео из Telegram: скачиваем (лимит Bot API 20 МБ) и отдаём на монтаж.
async function handleTelegramVideo(chatId, msg) {
  const isPdf = Boolean(msg.document && (msg.document.mime_type === 'application/pdf' || /\.pdf$/i.test(msg.document.file_name || '')))
  const media = isPdf ? msg.document : msg.video || msg.video_note || (msg.document?.mime_type?.startsWith('video/') ? msg.document : null)
  if (!media) return false
  const sizeMb = (media.file_size || 0) / 1024 / 1024
  if (sizeMb > 20) {
    await sendText(chatId, `Файл ${sizeMb.toFixed(0)} МБ: Telegram не даёт боту скачивать файлы больше 20 МБ. Загрузите его в приложении AI-офис кнопкой 📎 (до ${process.env.VIDEO_MAX_MB || 150} МБ).`, isPdf ? 'specs' : 'video')
    return true
  }
  try {
    const f = await tg('getFile', { file_id: media.file_id })
    const res = await fetch(`${TG_BASE}/file/bot${TG_TOKEN}/${f.file_path}`)
    if (!res.ok) throw new Error(`скачивание: HTTP ${res.status}`)
    fs.mkdirSync(VIDEO_IN, { recursive: true })
    const ext = isPdf ? '.pdf' : path.extname(f.file_path) || '.mp4'
    const file = path.join(VIDEO_IN, `in_${Date.now()}${ext}`)
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()))
    if (isPdf) processPdf(chatId, file, msg.caption || '', msg.document.file_name || '').catch(e => console.error('[pdf]', e.message))
    else processVideo(chatId, file, msg.caption || '').catch(e => console.error('[video]', e.message))
  } catch (e) {
    await sendText(chatId, `Не удалось получить видео: ${e.message}`, 'video')
  }
  return true
}

// ---- Claude --------------------------------------------------------------
async function ask(history, chatId) {
  const convo = [...history]
  const tools = [...toolMap.values()].map(t => t.definition)

  for (let step = 0; step < MAX_TOOL_STEPS; step++) {
    const body = { model: MODEL, max_tokens: 1500, system: SYSTEM_PROMPT, messages: convo }
    if (tools.length) body.tools = tools

    const res = await fetch(`${process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com'}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify(body),
    })
    if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`)

    const data = await res.json()

    if (data.stop_reason === 'tool_use' && tools.length) {
      convo.push({ role: 'assistant', content: data.content })
      const results = []
      for (const block of data.content) {
        if (block.type !== 'tool_use') continue
        const tool = toolMap.get(block.name)
        let output
        try {
          output = tool ? await tool.run(block.input, { chatId }) : JSON.stringify({ error: `Неизвестный инструмент: ${block.name}` })
        } catch (e) {
          output = JSON.stringify({ error: e.message })
        }
        results.push({ type: 'tool_result', tool_use_id: block.id, content: String(output) })
      }
      convo.push({ role: 'user', content: results })
      continue
    }

    const text = data.content
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('\n')
      .trim()
    return text || 'Не получилось сформировать ответ.'
  }
  return 'Не удалось завершить запрос.'
}

// ---- Telegram ------------------------------------------------------------
async function tg(method, body, token = TG_TOKEN) {
  const res = await fetch(`${TG_BASE}/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const json = await res.json()
  if (!json.ok) throw new Error(`${method}: ${json.description}`)
  return json.result
}

async function sendText(chatId, text, agent = 'system') {
  // Командный пункт приложения «AI-офис» — виртуальный чат 'app': пишем в ленту, а не в Telegram.
  if (chatId === 'app') return void pushFeed(agent, text)
  // 't2:ID' — через отдельный бот рассылки закупок. Если он недоступен, отправляем основным ботом.
  const via2 = String(chatId).match(/^t2:(.+)$/)
  const token = via2 && TENDERS_BOT_TOKEN ? TENDERS_BOT_TOKEN : TG_TOKEN
  const chat = via2 ? via2[1] : chatId
  // Telegram принимает до 4096 символов в одном сообщении.
  for (let i = 0; i < text.length; i += 4000) {
    const part = text.slice(i, i + 4000)
    try {
      await tg('sendMessage', { chat_id: chat, text: part }, token)
    } catch (e) {
      if (token === TG_TOKEN) throw e
      console.error('[tenders] отдельный бот не смог отправить, шлю основным:', e.message)
      await tg('sendMessage', { chat_id: chat, text: part })
    }
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))
const histories = new Map()

// История должна начинаться с сообщения пользователя.
function trimHistory(hist) {
  const sliced = hist.slice(-MAX_HISTORY)
  while (sliced.length && sliced[0].role !== 'user') sliced.shift()
  return sliced
}

// Разведка сайта: бот открывает страницу своим браузером и присылает поля поиска, таблицы и запросы к API.
// Нужна, чтобы подключить новый источник закупок (команда /explore https://сайт [текст ссылки для нажатия]).
async function explore(chatId, url, clickText) {
  await sendText(chatId, `Изучаю страницу ${url}, это займёт 1–2 минуты…`, 'tenders')
  const out = path.join(ROOT, 'bot', '.state', 'explore.txt')
  fs.mkdirSync(path.dirname(out), { recursive: true })
  const args = [path.join(ROOT, 'tenders', 'explore.py'), url, '--out', out, '--wait', '6']
  if (clickText) args.push('--click', clickText)
  const res = await track('tenders', 'Изучаю сайт', new Promise(resolve => {
    const p = spawn(PYTHON, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    let err = ''
    const timer = setTimeout(() => p.kill(), 150000)
    p.stderr.on('data', d => (err += d))
    p.on('error', e => resolve({ ok: false, error: e.message }))
    p.on('close', code => {
      clearTimeout(timer)
      resolve(code === 0 ? { ok: true } : { ok: false, error: err.trim().split('\n').slice(-3).join(' ').slice(0, 400) || `код ${code}` })
    })
  }))
  if (!res.ok) return sendText(chatId, `Не удалось открыть страницу: ${res.error}`, 'tenders')
  const text = fs.readFileSync(out, 'utf8')
  for (let i = 0; i < text.length; i += 3500) await sendText(chatId, text.slice(i, i + 3500), 'tenders')
}

const HELP = `Команды:
/tenders — найти закупки (товар, запрос ценовых предложений)
/tender 1275177 — точный товар, спецификация, цены и маржа по закупке
/margin 6 — тестовый отбор по марже на первых N текущих закупках (по умолчанию 6)
/price 1275177 2 — только лот 2 закупки: точный товар, спецификация, цены, маржа, ссылки на зарубежные сайты
/price 1275177 — все лоты закупки (то же, что /tender). Работает и для госзакупок (8-значные номера)
/price насос ручной гидравлический 2л | 130000 — цены на товар; после «|» цена заказчика за единицу для расчёта маржи
/explore https://сайт — изучить страницу нового источника закупок (служебная)
PDF: пришлите PDF боту (документом) или загрузите кнопкой 📎: бот определит, какой товар нужен, достанет требования и найдёт цены. В подписи можно «| цена заказчика».
Видео: пришлите видео боту (до 20 МБ) или загрузите кнопкой 📎 в AI-офисе. В подписи: заголовок, «стиль: кино|тёплый|чб|резкий», «без субтитров», «без нарезки». Бот вернёт рилс 9:16: паузы вырезаны, резкая цветокоррекция, заголовок.
/reset — очистить историю чата с ИИ
Можно писать и словами: «тендеры», «тендер 1275177», «цены кабель ВВГ».`

async function handleMessage(chatId, text) {
  // Простые слова вместо команд
  const w = text.trim()
  if (/^(найди|найти)?\s*тендеры?$/i.test(w)) text = '/tenders'
  else if (/^тендер\s*№?\s*(\d{5,9})$/i.test(w)) text = '/tender ' + w.match(/(\d{5,9})/)[1]
  else if (/^цены?\s+.+/i.test(w)) text = '/price ' + w.replace(/^цены?\s+/i, '')

  if (text === '/help') return sendText(chatId, HELP, 'assistant')
  const ex = text.match(/^\/explore\s+(https?:\/\/\S+)(?:\s+(.+))?$/)
  if (ex) return explore(chatId, ex[1], ex[2])
  const pm = text.match(/^\/price\s+([\s\S]+)$/)
  // /price 1275177 2 (или 1275177-2, «1275177 лот 2»): закупка и номер лота. Один номер: закупка целиком.
  const pl = pm && pm[1].trim().match(/^№?\s*(\d{5,9})(?:\s*[-–/]\s*|\s+(?:лот\s*)?)(\d{1,3})$/i)
  if (pl) {
    await sendText(chatId, `Закупка ${pl[1]}, лот ${pl[2]}: читаю спецификацию, определяю точный товар и ищу цены. Это займёт несколько минут…`, 'prices')
    return sendDetails([chatId], [pl[1]], { ai: true, lot: pl[2] })
  }
  if (pm && /^№?\s*\d{5,9}$/.test(pm[1].trim())) {
    const num = pm[1].match(/\d{5,9}/)[0]
    await sendText(chatId, `«${num}» похоже на номер закупки. Разбираю закупку целиком; чтобы только один лот, напишите /price ${num} 2.`, 'prices')
    return handleMessage(chatId, '/tender ' + num)
  }
  if (pm) {
    const [q, revStr] = pm[1].split('|').map(x => x.trim())
    const rev = Number((revStr || '').replace(/[^\d.]/g, '')) || undefined
    await sendText(chatId, `Ищу цены на «${q}»…`, 'prices')
    const res = await fetchPrices([q])
    return sendText(chatId, res.ok ? priceBlock({ price_per_unit: rev, quantity: 1 }, res.results?.[0]) : `Не удалось получить цены: ${res.error}`, 'prices')
  }
  if (text === '/price') return sendText(chatId, 'Укажите товар: /price насос ручной гидравлический 2л | 130000', 'prices')

  if (text === '/start') {
    return sendText(chatId, `Привет! Напишите, что нужно сделать, и я помогу с планом.\nВаш chat id: ${chatId}\n/tenders — список закупок (товар, запрос ценовых предложений).\n/tender 1275177 — точный товар, спецификация, цены и маржа.\n/price товар | цена заказчика — цены и маржа.\n/help — все команды.\n/reset — очистить историю.`)
  }
  if (text === '/tenders') {
    await sendText(chatId, 'Ищу закупки на портале, это займёт около минуты…', 'tenders')
    return checkTenders([chatId], { all: true })
  }
  const scr = text.match(/^\/margin(?:\s+(\d{1,2}))?$/)
  if (scr) {
    const n = Number(scr[1] || 6)
    await sendText(chatId, `Тестовый отбор по марже: беру ${n} самых дешёвых текущих закупок (срок не менее ${MIN_DAYS} дн.), читаю спецификации и ищу цены. Это займёт несколько минут…`, 'tenders')
    return checkTenders([chatId], { screen: true, report: true, limit: n })
  }
  const one = text.match(/^\/tender\s+№?(\d{5,9})\b/)
  if (one) {
    await sendText(chatId, `Открываю закупку №${one[1]} на портале, это займёт около минуты…`, 'specs')
    return sendDetails([chatId], [one[1]], { ai: true })
  }
  if (text === '/tender') {
    return sendText(chatId, 'Укажите номер закупки: /tender 1275177')
  }
  if (text === '/reset') {
    histories.delete(chatId)
    return sendText(chatId, 'История очищена.')
  }

  if (!ANTHROPIC_KEY) {
    return sendText(chatId, 'Чат с ИИ сейчас отключён (не задан ключ Anthropic). Доступны команды: /help.', 'assistant')
  }

  const hist = histories.get(chatId) || []
  hist.push({ role: 'user', content: text })

  try {
    const reply = await track('assistant', 'Отвечаю на вопрос', ask(trimHistory(hist), chatId))
    hist.push({ role: 'assistant', content: reply })
    histories.set(chatId, trimHistory(hist))
    await sendText(chatId, reply, 'assistant')
  } catch (e) {
    console.error('[bot] ask failed:', e.message)
    await sendText(chatId, 'Произошла ошибка, попробуйте ещё раз позже.', 'assistant')
  }
}

// ---- Руководитель офиса: инструменты, которыми ИИ-помощник управляет агентами -------
function registerCoordinatorTools() {
  if (toolMap.has('lot_report')) return
  registerTool(
    {
      name: 'lot_report',
      description:
        'Полный разбор одной закупки или одного лота: открывает закупку на портале (zakup.sk.kz 7 цифр, goszakup.gov.kz 8 цифр), читает спецификацию, определяет точный товар, ищет цены (Satu, Google), сверяет товары с ТЗ, считает маржу, даёт ссылки на зарубежные сайты. Занимает 2–5 минут. Спецификации (PDF) отправляются пользователю в чат.',
      input_schema: {
        type: 'object',
        properties: {
          tender: { type: 'string', description: 'Номер закупки, только цифры' },
          lot: { type: 'string', description: 'Номер лота (порядковый 1, 2, … или номер из карточки). Если не указан, разбираются первые лоты закупки' },
        },
        required: ['tender'],
      },
    },
    async (input, ctx = {}) => {
      const id = String(input?.tender || '').replace(/\D/g, '')
      if (!id) return JSON.stringify({ error: 'Не указан номер закупки' })
      const res = await fetchDetails([id])
      const t = (res.tenders || [])[0]
      if (!res.ok || !t || !t.ok) return JSON.stringify({ error: t?.error || res.error || 'Портал не вернул данные закупки' })
      let tt = t
      if (input?.lot) {
        const found = findLot(t, input.lot)
        if (!found) return JSON.stringify({ error: `Лота «${input.lot}» в закупке нет`, lots: (t.lots || []).slice(0, 30).map((l, i) => `${i + 1}) ${l.number}: ${l.exact_product?.[0]?.trim() || l.name}`) })
        tt = { ...t, lots: [found], lots_total: 1 }
      }
      const analysis = await track('specs', 'ИИ разбирает лот', analyzeLots(tt))
      const prices = await lotPriceBlocks(tt, analysis?.queries, analysis?.intl)
      if (ctx.chatId) {
        const files = [...new Set([...(tt.lots || []).map(l => l.spec_pdf), ...(tt.documents || []).map(d => d.path)].filter(Boolean))].slice(0, PDF_MAX)
        for (const f of files) await sendDocument(ctx.chatId, f, `Документ закупки №${tt.number}`).catch(() => {})
      }
      return [describeTender(tt), analysis?.text, ...prices].filter(Boolean).join('\n\n').slice(0, 12000)
    },
  )
  registerTool(
    {
      name: 'price_check',
      description: 'Цены на товар по названию (Satu.kz и Google Покупки) и маржа, если указана цена заказчика за единицу.',
      input_schema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Название товара с главным параметром, например «насос ручной гидравлический 2л»' },
          customer_price: { type: 'number', description: 'Цена заказчика за единицу, тг (для расчёта маржи)' },
        },
        required: ['query'],
      },
    },
    async input => {
      const res = await fetchPrices([String(input.query)])
      return res.ok ? priceBlock({ price_per_unit: Number(input.customer_price) || undefined, quantity: 1 }, res.results?.[0]) : JSON.stringify({ error: res.error })
    },
  )
  registerTool(
    {
      name: 'run_margin_screen',
      description: 'Запускает отбор текущих закупок Самрук-Қазына по марже (порог TENDERS_MIN_MARGIN, срок приёма не менее TENDERS_MIN_DAYS). Идёт несколько минут, результат приходит в чат отдельными сообщениями.',
      input_schema: { type: 'object', properties: { limit: { type: 'number', description: 'Сколько закупок проверить (по умолчанию 6, не больше 20)' } }, required: [] },
    },
    async (input, ctx = {}) => {
      if (!ctx.chatId) return JSON.stringify({ error: 'Нет чата для результата' })
      const n = Math.min(20, Math.max(1, Number(input?.limit) || 6))
      checkTenders([ctx.chatId], { screen: true, report: true, limit: n }).catch(e => console.error('[tenders]', e.message))
      return `Запущено: проверяю ${n} закупок, порог маржи ${MIN_MARGIN}%, срок не менее ${MIN_DAYS} дн. Результат придёт в чат через несколько минут.`
    },
  )
  registerTool(
    {
      name: 'office_status',
      description: 'Кто из сотрудников офиса (агентов) сейчас чем занят.',
      input_schema: { type: 'object', properties: {}, required: [] },
    },
    async () => JSON.stringify(Object.fromEntries(Object.entries(agents).map(([k, v]) => [k, v.status === 'working' ? `занят: ${v.task}` : v.status === 'idle' ? 'свободен' : v.status]))),
  )
}


async function main() {
  registerCoordinatorTools()
  if (!TG_TOKEN) {
    console.error('Нужна переменная TELEGRAM_BOT_TOKEN')
    process.exit(1)
  }
  if (!ANTHROPIC_KEY) {
    console.warn('[bot] ANTHROPIC_API_KEY не задан: чат с ИИ отключён, работают /tenders и автопоиск закупок.')
  }
  if (!ALLOWED.length) {
    console.warn('[bot] ALLOWED_CHAT_IDS не задан: отвечаем любому. Задайте свой chat id.')
  }

  console.log(`Бот запущен, модель ${MODEL}, инструментов: ${toolMap.size}`)
  if (process.env.APP_KEY) {
    if (process.env.APP_KEY.length < 12) console.warn('[api] APP_KEY короткий: задайте не менее 12 символов.')
    startApi({
      key: process.env.APP_KEY,
      port: Number(process.env.APP_PORT || 8787),
      officeDir: path.join(ROOT, 'office'),
      specsDir: SPECS_DIR,
      videoOutDir: VIDEO_OUT,
      videoInDir: VIDEO_IN,
      onCommand: t => handleMessage('app', t),
      onVideo: (file, caption) => (/\.pdf$/i.test(file) ? processPdf('app', file, caption) : processVideo('app', file, caption)),
    })
  } else {
    console.log('[api] приложение AI-офис выключено (не задан APP_KEY)')
  }
  startTenderSchedule()
  let offset = 0

  while (true) {
    let updates
    try {
      updates = await tg('getUpdates', { offset, timeout: 30 })
    } catch (e) {
      console.error('[bot]', e.message)
      await sleep(5000)
      continue
    }

    for (const update of updates) {
      offset = update.update_id + 1
      const msg = update.message
      if (!msg || (!msg.text && !msg.video && !msg.video_note && !msg.document)) continue

      const chatId = String(msg.chat.id)
      if (ALLOWED.length && !ALLOWED.includes(chatId)) {
        if (msg.text === '/start') await sendText(chatId, `Доступ закрыт. Ваш chat id: ${chatId}`).catch(() => {})
        continue
      }

      if (!msg.text) {
        await handleTelegramVideo(chatId, msg).catch(e => console.error('[bot]', e.message))
        continue
      }
      await handleMessage(chatId, msg.text).catch(e => console.error('[bot]', e.message))
    }
  }
}

main()
