import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';

const HTML = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>小小轩直播浮层</title>
<style>body{margin:0;background:transparent;color:#f1ffea;font:20px "Microsoft YaHei",sans-serif}
ol{margin:8px;padding:0;list-style:none;display:grid;gap:6px}li{justify-self:start;max-width:92vw;
background:#152926e8;border:1px solid #557a63;border-radius:10px;padding:7px 12px;overflow-wrap:anywhere}
.reply{color:#c6ef9a}</style><ol id="feed"></ol><script src="client.js"></script></html>`;
const JS = `const feed=document.getElementById('feed');const source=new EventSource('feed');
source.onmessage=event=>{const item=JSON.parse(event.data),row=document.createElement('li');
row.className=item.label==='小小轩'?'reply':'';row.textContent=item.label+' · '+item.name+' '+item.text;
feed.append(row);while(feed.children.length>5)feed.firstChild.remove();};`;

export class ObsOverlay {
  #server;
  #clients = new Set();
  #recent = [];

  async start() {
    if (this.#server) await this.stop();
    const root = '/' + randomBytes(18).toString('base64url') + '/';
    const server = createServer((req, res) => {
      const host = `127.0.0.1:${server.address().port}`;
      if (req.method !== 'GET' || req.headers.host !== host || !req.url?.startsWith(root)) {
        res.writeHead(404).end();
        return;
      }
      const path = req.url.slice(root.length);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'");
      if (!path) { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end(HTML); }
      else if (path === 'client.js') { res.setHeader('Content-Type', 'text/javascript; charset=utf-8'); res.end(JS); }
      else if (path === 'feed' && this.#clients.size < 6) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(': connected\n\n');
        for (const item of this.#recent) this.#send(res, item);
        this.#clients.add(res);
        res.on('close', () => this.#clients.delete(res));
      } else { res.writeHead(404).end(); }
    });
    this.#server = server;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      return `http://127.0.0.1:${server.address().port}${root}`;
    } catch (error) {
      this.#server = undefined;
      throw error;
    }
  }

  broadcast(item) {
    if (!this.#server) return;
    this.#recent.push(item);
    if (this.#recent.length > 5) this.#recent.shift();
    for (const client of this.#clients) this.#send(client, item);
  }

  #send(client, item) {
    if (!client.write('data: ' + JSON.stringify(item) + '\n\n')) client.destroy();
  }

  async stop() {
    const server = this.#server;
    this.#server = undefined;
    this.#recent = [];
    for (const client of this.#clients) client.end();
    this.#clients.clear();
    if (server) await new Promise(resolve => server.close(resolve));
  }
}
