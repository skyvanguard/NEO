// The web server of the functional test: the pages a browser render is checked against. It runs in
// a container of the throwaway test pair and plays a public site; nothing else can reach it.
// It counts what it is asked for, so that a test can tell what the browser did not request.
import { createServer } from 'node:http'

const hits = new Map()
const count = (key) => { hits.set(key, (hits.get(key) ?? 0) + 1) }

/** A page whose text exists only after its script ran. */
const JS_PAGE = `<!doctype html><html><head><title>Built by a script</title></head><body><div id="root"></div>
<script>
  const words = ['rendered', 'by', 'the', 'browser'];
  document.getElementById('root').innerHTML = '<main><h1>Quotes</h1><p id="built">' + words.join(' ') + ': ' + (6 * 7) + '</p></main>';
</script></body></html>`

/** A page that tries to reach addresses it must not, and writes what happened into its text. */
const probePage = targets => `<!doctype html><html><head><title>Probe</title></head><body><pre id="out">pending</pre>
<script>
  const targets = ${JSON.stringify(targets)};
  const fetched = target => fetch(target, { mode: 'no-cors', signal: AbortSignal.timeout(4000) }).then(() => 'answered', () => 'failed');
  const loaded = target => new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve('loaded');
    image.onerror = () => resolve('failed');
    image.src = target;
    document.body.appendChild(image);
  });
  Promise.all(targets.map(async target => target + ' fetch=' + await fetched(target) + ' img=' + await loaded(target)))
    .then((lines) => { document.getElementById('out').textContent = 'probe done\\n' + lines.join('\\n'); });
</script></body></html>`

/** A page that reports the state a previous visit may have left, then leaves some. */
const STATE_PAGE = `<!doctype html><html><head><title>State</title></head><body><pre id="out"></pre>
<script>
  const before = { cookie: document.cookie, stored: localStorage.getItem('visit') };
  document.cookie = 'visit=1; max-age=3600';
  localStorage.setItem('visit', '1');
  document.getElementById('out').textContent = 'state before: ' + JSON.stringify(before);
</script></body></html>`

const html = (response, body, status = 200) => {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'max-age=3600' })
  response.end(body)
}

const server = createServer((request, response) => {
  const url = new URL(request.url, 'http://test')
  count(url.pathname)
  switch (url.pathname) {
    case '/js': return html(response, JS_PAGE)
    case '/probe': return html(response, probePage(url.searchParams.getAll('target')))
    case '/state': return html(response, STATE_PAGE)
    case '/slow':
      // Headers at once, the document never: the navigation cannot finish.
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.write('<!doctype html><html><body><p>start</p>')
      return undefined
    case '/huge': return html(response, `<!doctype html><html><body><p>${'word '.repeat(600_000)}</p></body></html>`)
    case '/redirect':
      response.writeHead(302, { location: url.searchParams.get('to') })
      return response.end()
    case '/status': return html(response, '<!doctype html><html><body><p>refused here</p></body></html>', Number(url.searchParams.get('code')))
    case '/assets':
      return html(response, '<!doctype html><html><body><p>assets</p><img src="/pixel.png"><video src="/clip.mp4"></video>'
        + '<style>@font-face { font-family: t; src: url(/font.woff2); } p { font-family: t; }</style><script src="/script.js"></script></body></html>')
    case '/script.js':
      response.writeHead(200, { 'content-type': 'text/javascript' })
      return response.end('document.body.dataset.script = "ran"')
    case '/pixel.png': case '/clip.mp4': case '/font.woff2':
      response.writeHead(200, { 'content-type': 'application/octet-stream' })
      return response.end('not really')
    case '/download':
      response.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="file.bin"' })
      return response.end('x'.repeat(1000))
    case '/popup': return html(response, '<!doctype html><html><body><p>opener page</p><script>window.open("/js")</script></body></html>')
    case '/busy': return html(response, '<!doctype html><html><body><p>spinning</p><script>for (;;) {}</script></body></html>')
    case '/odd-status':
      // A status line no HTTP response may carry, written past this server's own checks.
      response.socket.end('HTTP/1.1 099 Odd\r\nContent-Type: text/html\r\nContent-Length: 22\r\n\r\n<p>odd status page</p>')
      return undefined
    case '/odd-reason':
      // A control character in the reason phrase, which an HTTP parser lets through.
      response.socket.end('HTTP/1.1 200 O\u0001K\r\nContent-Type: text/html\r\nContent-Length: 22\r\n\r\n<p>odd reason page</p>')
      return undefined
    case '/hits':
      response.writeHead(200, { 'content-type': 'application/json' })
      return response.end(JSON.stringify(Object.fromEntries(hits)))
    default: return html(response, '<!doctype html><html><body><p>no such test page</p></body></html>', 404)
  }
})

server.listen(80, '0.0.0.0')
for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { process.exit(0) })
