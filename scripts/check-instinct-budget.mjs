import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'

const invalidBudget = 'UTF-16 budgets must be non-negative integers'

function validateBudget(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(invalidBudget)
  return value
}

function parseBudget(value) {
  if (value === undefined) return
  if (!/^\d+$/.test(value)) throw new Error(invalidBudget)
  return validateBudget(Number(value))
}

export function checkInstinctBudget(text, { maxUtf16 = 3740, overheadUtf16 = 1320, raw = false } = {}) {
  if (typeof text !== 'string') throw new TypeError('Expected string text')
  validateBudget(maxUtf16)
  validateBudget(overheadUtf16)
  const total = text.length + (raw ? 0 : overheadUtf16)
  return { total, maxUtf16, ok: total <= maxUtf16 }
}

if (import.meta.main) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        'max-utf16': { type: 'string' },
        'overhead-utf16': { type: 'string' },
        raw: { type: 'boolean' },
      },
    })
    if (!positionals.length) throw new Error('Expected at least one file')
    const options = {
      maxUtf16: parseBudget(values['max-utf16']),
      overheadUtf16: parseBudget(values['overhead-utf16']),
      raw: values.raw,
    }
    for (const file of positionals) {
      let text
      try {
        text = readFileSync(file, 'utf8')
      } catch (error) {
        console.error(`${file}: ${error.message}`)
        process.exitCode = 1
        continue
      }
      const { total, maxUtf16, ok } = checkInstinctBudget(text, options)
      console.log(`${file}: ${total}/${maxUtf16} UTF-16 units (${ok ? 'OK' : 'OVER_LIMIT'})`)
      if (!ok) process.exitCode = 1
    }
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
