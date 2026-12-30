import { createServer } from 'node:http'
import { networkInterfaces } from 'node:os'
import { randomBytes } from 'node:crypto'
import { formatHostForUrl, isLanHostname, isLoopbackBindHost } from '../../http.mjs'

export function privateInterfaces() {
  return Object.values(networkInterfaces()).flat().filter(item =>
    item && !item.internal && isLanHostname(item.address) && !isLoopbackBindHost(item.address) &&
    !/^169\.254\.|^fe[89ab]/i.test(item.address)).map(item => item.address)
}

export function lanListeners(handler, addresses = privateInterfaces) {
  const extra = new Map()
  let urls = [], errors = [], tail = Promise.resolve()
  const close = async ip => {
    const srv = extra.get(ip)
    extra.delete(ip)
    await new Promise(resolve => {
      srv.close(() => resolve())
      srv.closeAllConnections()
    })
  }
  async function sync(base, on) {
    const ips = new Set(on || !isLoopbackBindHost(base.address) ? addresses() : [])
    const covers = ip => ip === base.address || base.address === '::' || (base.address === '0.0.0.0' && !ip.includes(':'))
    for (const ip of extra.keys()) if (!on || !ips.has(ip)) await close(ip)
    errors = []
    if (on) for (const ip of ips) {
      if (covers(ip) || extra.has(ip)) continue
      const srv = createServer(handler)
      try {
        await new Promise((resolve, reject) => {
          srv.once('error', reject)
          srv.listen(base.port, ip, () => { srv.off('error', reject); resolve() })
        })
        extra.set(ip, srv)
      } catch { errors.push(ip) }
    }
    urls = [...ips].filter(ip => covers(ip) || extra.has(ip)).map(ip => 'http://' + formatHostForUrl(ip) + ':' + base.port)
    return { urls, errors }
  }
  return {
    sync(base, on) { tail = tail.catch(() => {}).then(() => sync(base, on)); return tail },
    status: () => ({ urls, errors, added: extra.size > 0 }),
    async close() {
      await tail.catch(() => {})
      for (const ip of extra.keys()) await close(ip)
    },
  }
}

// Neither the destination nor a path comes from query parameters, Referer or forwarded headers.
export function goPage(res, origin, lan, preference, english) {
  const nonce = randomBytes(18).toString('base64')
  const escape = s => s.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
  const title = english ? 'Choose a connection' : '选择连接方式'
  const info = english ? 'If the browser blocks the local address, go back and open the public link.' : '若浏览器阻止局域网访问，请返回此页选择公网直达。'
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
    'content-security-policy': `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'`,
  })
  res.end(`<!doctype html><html lang="${english ? 'en' : 'zh-CN'}"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style nonce="${nonce}">body{color-scheme:light dark;font:16px/1.6 system-ui;max-width:34rem;margin:12vh auto;padding:1.5rem}h1{font-size:1.5rem}a{display:inline-block;background:#116e60;color:white;text-decoration:none;padding:.7rem 1rem;border-radius:.6rem;margin:.5rem .5rem 0 0}</style>
<h1>${title}</h1><p>${info}</p>
${lan ? '<a id="lan" href="' + escape(lan) + '/">' + (english ? 'Local network' : '局域网直达') + '</a>' : ''}
<a id="public" href="${escape(origin)}/">${english ? 'Public address' : '公网直达'}</a>
<script nonce="${nonce}">
const local = document.getElementById('lan'), remote = document.getElementById('public')
const visiting = performance.getEntriesByType('navigation')[0]
if (!local || ${preference === 'always_public'}) location.replace(remote.href)
else if (visiting?.type !== 'back_forward') {
  const fallback = setTimeout(() => location.replace(remote.href), 2800)
  addEventListener('pagehide', () => clearTimeout(fallback), { once:true })
  document.addEventListener('click', () => clearTimeout(fallback), { once:true })
  location.assign(local.href)
}
</script></html>`)
}
