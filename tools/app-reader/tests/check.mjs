import {readFileSync} from 'node:fs'
import assert from 'node:assert/strict'
import {createReader} from '../../../ide/reader.mjs'
import {cases} from './cases.mjs'
const file = path => readFileSync(new URL((path.startsWith('tests/') ? '../' : '../../../ide/') + path, import.meta.url))
const wasm = file('reader.wasm')
const expected = cases(createReader, wasm)
console.log('Node', process.version, expected.checks, 'checks passed')
if (process.argv.includes('--browsers')) {
  const {chromium, webkit} = await import(process.env.PLAYWRIGHT_MODULE || 'playwright-core')
  const assets = {
    '/': ['text/html', '<!doctype html><title>App reader</title>'],
    '/reader.mjs': ['text/javascript', file('reader.mjs')],
    '/tests/cases.mjs': ['text/javascript', file('tests/cases.mjs')],
    '/reader.wasm': ['application/wasm', wasm]
  }
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch({headless: true})
    try {
      const page = await browser.newPage()
      // Synthetic origin. Serve only these four in-memory assets.
      await page.route('**/*', async route => {
        const url = new URL(route.request().url())
        const item = url.origin === 'https://reader.invalid' && assets[url.pathname]
        if (!item) return route.abort()
        return route.fulfill({contentType: item[0], body: item[1]})
      })
      await page.goto('https://reader.invalid/')
      const observed = await page.evaluate(async () => {
        const {createReader} = await import('/reader.mjs')
        const {cases} = await import('/tests/cases.mjs')
        return cases(createReader, await (await fetch('/reader.wasm')).arrayBuffer())
      })
      assert.deepEqual(observed, expected)
      console.log(engine.name(), browser.version(), observed.checks, 'checks passed, matches Node')
    } finally {
      await browser.close()
    }
  }
}
