// Builds a single self-contained HTML file of the whole public site that opens
// by double-click (no server, no internet). Used to share previews with the
// officers before launch.
//
//   npm run build && npm run preview   -> preview/Detachment-725-Website-Preview.html
//
// It renders every exported page in headless Chromium, inlines the stylesheet,
// fonts and images as data URIs, and adds a tiny script for page switching,
// the menus, and the scroll-in animations.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, extname } from "node:path";

const OUT = "out";
const PORT = 3299;
const LIVE = "https://www.stcharlesmarine.com";
const EXEC = process.env.CHROMIUM_PATH || "/opt/pw-browsers/chromium";

const mime = { ".html": "text/html", ".css": "text/css", ".js": "application/javascript", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".woff2": "font/woff2", ".json": "application/json", ".pdf": "application/pdf", ".txt": "text/plain", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json" };

// Tiny static server for the export (python's server mangles extension-less files).
const server = createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
  let f = join(OUT, p);
  if (existsSync(f) && statSync(f).isDirectory()) f = join(f, "index.html");
  if (!existsSync(f)) { res.statusCode = 404; return res.end("nf"); }
  res.setHeader("Content-Type", mime[extname(f)] || "application/octet-stream");
  res.end(readFileSync(f));
});
await new Promise((r) => server.listen(PORT, r));

// Public routes = every index.html except the private HQ and error pages.
const routes = ["/"];
for (const d of readdirSync(OUT)) {
  const idx = join(OUT, d, "index.html");
  if (statSync(join(OUT, d)).isDirectory() && existsSync(idx) && !d.startsWith("hq-") && !d.startsWith("_") && d !== "404") routes.push(`/${d}/`);
}
const slug = (r) => (r === "/" ? "home" : r.replace(/\//g, ""));

const dataUri = (p) => {
  const f = join(OUT, p.split("?")[0]);
  if (!existsSync(f)) return null;
  return `data:${mime[extname(f)] || "application/octet-stream"};base64,${readFileSync(f).toString("base64")}`;
};

const browser = await chromium.launch({ executablePath: EXEC });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });

// Stylesheet + fonts from the home page's <head>.
await page.goto(`http://localhost:${PORT}/`, { waitUntil: "networkidle" });
const htmlClass = await page.evaluate(() => document.documentElement.className);
const bodyClass = await page.evaluate(() => document.body.className);
const cssHrefs = await page.$$eval('link[rel="stylesheet"]', (ls) => ls.map((l) => l.getAttribute("href")));
let css = cssHrefs.map((h) => readFileSync(join(OUT, h.split("?")[0]), "utf8")).join("\n");
// Keep only the Latin font subsets (the others are Cyrillic/Vietnamese etc.)
// and inline them. Font URLs are relative to the CSS file's folder.
css = css.replace(/@font-face\{[^}]*\}/g, (block) => {
  const range = block.match(/unicode-range:([^;}]+)/);
  if (range && !/U\+\?\?|U\+0000-00FF|U\+0-FF/i.test(range[1])) return "";
  return block.replace(/url\((['"]?)([^'")]+)\1\)/g, (m, q, u) => {
    const p = u.startsWith("/") ? u : "/_next/static/chunks/" + u;
    const d = dataUri(p.replace("/chunks/../", "/"));
    return d ? `url(${d})` : m;
  });
});
css = css.replace(/url\((['"]?)(\/_next\/static\/media\/[^'")]+)\1\)/g, (m, q, p) => {
  const d = dataUri(p);
  return d ? `url(${d})` : m;
});

// Dropdown menus are only in the DOM while open: capture each one once.
const menus = {};
const groupLabels = await page.$$eval('nav[aria-label="Main"] button[aria-haspopup="menu"]', (bs) => bs.map((b) => b.textContent.trim()));
for (const label of groupLabels) {
  await page.click(`nav[aria-label="Main"] button[aria-haspopup="menu"]:has-text("${label}")`);
  menus[label] = await page.$eval('nav[aria-label="Main"] [role="menu"]', (m) => m.outerHTML);
  await page.keyboard.press("Escape");
  await page.mouse.click(5, 600);
}

const pages = [];
for (const route of routes) {
  await page.goto(`http://localhost:${PORT}${route}`, { waitUntil: "networkidle" });
  await page.waitForTimeout(250);
  const body = await page.evaluate(() => {
    document.querySelectorAll("script, next-route-announcer, [role='menu']").forEach((n) => n.remove());
    return document.body.innerHTML;
  });
  pages.push({ route, body });
}
await browser.close();
server.close();

const assets = {}; // path -> data URI, stored once and assigned by script
function asset(p) {
  p = p.split("?")[0];
  if (!(p in assets)) assets[p] = dataUri(p);
  return assets[p] ? p : null;
}
// Prefer the 800px WebP for photos: plenty for a preview, a fraction of the size.
function photoVariant(p) {
  const m = p.match(/^(\/photos\/.+)\.(jpe?g|png|webp)$/i);
  if (!m) return p;
  const base = m[1].replace(/-800$/, "");
  return existsSync(join(OUT, `${base}-800.webp`)) ? `${base}-800.webp` : p;
}
function rewrite(html) {
  // <picture> with WebP sources -> one <img> that the script fills from the asset map.
  html = html.replace(/<picture[^>]*>([\s\S]*?)<\/picture>/g, (m, inner) => inner.replace(/<source[^>]*>/g, ""));
  html = html.replace(/<img\b([^>]*)>/g, (m, attrs) => {
    attrs = attrs.replace(/\s(?:srcset|srcSet|sizes|loading|fetchpriority)="[^"]*"/gi, "");
    attrs = attrs.replace(/\ssrc="(\/[^"]*)"/, (mm, p) => {
      const key = asset(photoVariant(p));
      return key ? ` data-pv="${key}"` : mm;
    });
    return `<img${attrs}>`;
  });
  // Other local references (svg logos, icons, poster images).
  html = html.replace(/(href|poster)="(\/(?:brand|icon|apple-icon|opengraph-image)[^"]*)"/g, (m, attr, p) => {
    const d = dataUri(p);
    return d ? `${attr}="${d}"` : m;
  });
  // Downloads and newsletters point at the live site (they turn on at launch).
  html = html.replace(/href="(\/(?:downloads|newsletters)\/[^"]*)"/g, (m, p) => `href="${LIVE}${p}" title="Available when the site goes live"`);
  // Internal page links become hash links inside this file.
  html = html.replace(/href="\/((?:[a-z0-9-]+\/)?)(#[^"]*)?"/g, (m, path, hash) => {
    const s = path ? path.replace(/\/$/, "") : "home";
    if (s.startsWith("hq-")) return 'href="#home"';
    return `href="#${s}"`;
  });
  // Menus: put the captured dropdown panel after each group button (hidden).
  for (const [label, menu] of Object.entries(menus)) {
    const re = new RegExp(`(<button[^>]*aria-haspopup="menu"[^>]*>${label}[\\s\\S]*?<\\/button>)`);
    html = html.replace(re, (m) => m + rewriteMenu(menu));
  }
  // Forms can't submit from a file; make that obvious.
  html = html.replace(/<form\b/g, '<form onsubmit="alert(\'Forms work once the site is live.\');return false;"');
  return html;
}
function rewriteMenu(menu) {
  return menu.replace(/href="\/([a-z0-9-]+)\/"/g, 'href="#$1"').replace("<div ", '<div hidden data-pv-menu ');
}

const stamp = new Date().toLocaleDateString("en-US", { month: "long", day: "numeric", year: "numeric" });
const script = `
(function(){
  function reveal(root){
    var els=(root||document).querySelectorAll('.pv-page:not([hidden]) .translate-y-8.opacity-0');
    if(!('IntersectionObserver' in window)){els.forEach(function(e){e.classList.remove('translate-y-8','opacity-0');e.classList.add('translate-y-0','opacity-100')});return}
    var io=new IntersectionObserver(function(es){es.forEach(function(x){if(x.isIntersecting){x.target.classList.remove('translate-y-8','opacity-0');x.target.classList.add('translate-y-0','opacity-100');io.unobserve(x.target)}})},{rootMargin:'0px 0px -10% 0px'});
    els.forEach(function(e){io.observe(e)});
  }
  function show(){
    var h=(location.hash||'#home').slice(1).split('?')[0];
    var pages=document.querySelectorAll('.pv-page');var hit=null;
    pages.forEach(function(p){var on=p.id==='pv-'+h;p.hidden=!on;if(on)hit=p});
    if(!hit){hit=document.getElementById('pv-home');hit.hidden=false}
    hit.querySelectorAll('img[data-pv]').forEach(function(i){if(!i.getAttribute('src'))i.src=PV_ASSETS[i.getAttribute('data-pv')]||''});
    window.scrollTo(0,0);
    document.querySelectorAll('[data-pv-menu]').forEach(function(m){m.hidden=true});
    reveal(hit);
  }
  document.addEventListener('click',function(e){
    var b=e.target.closest('button[aria-haspopup="menu"]');
    if(b){var m=b.nextElementSibling;var open=m&&!m.hidden;document.querySelectorAll('[data-pv-menu]').forEach(function(x){x.hidden=true});if(m&&!open)m.hidden=false;e.preventDefault();return}
    if(!e.target.closest('[data-pv-menu]'))document.querySelectorAll('[data-pv-menu]').forEach(function(x){x.hidden=true});
    var t=e.target.closest('button[aria-label="Toggle menu"]');
    if(t){var nav=t.closest('header').querySelector('nav.xl\\\\:hidden');var open=nav.classList.contains('max-h-0');nav.classList.toggle('max-h-0',!open);nav.classList.toggle('opacity-0',!open);nav.classList.toggle('max-h-[60rem]',open);nav.classList.toggle('opacity-100',open);t.setAttribute('aria-expanded',String(open))}
    var up=e.target.closest('button[aria-label="Back to top"]');if(up){window.scrollTo({top:0,behavior:'smooth'})}
  });
  window.addEventListener('hashchange',show);
  show();
})();`;

const pageHtml = pages.map((p) => `<div class="pv-page" id="pv-${slug(p.route)}" hidden>${rewrite(p.body)}</div>`).join("\n");
const html = `<!doctype html>
<html lang="en" class="${htmlClass}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Preview: St. Charles County Detachment 725, Marine Corps League</title>
<style>${css}</style>
<style>
.pv-badge{position:fixed;left:12px;bottom:12px;z-index:9999;background:#8a1538;color:#f6f3ea;font:600 11px/1.2 system-ui,sans-serif;letter-spacing:.08em;text-transform:uppercase;padding:6px 10px;border-radius:3px;box-shadow:0 2px 8px rgba(0,0,0,.4);opacity:.92}
.pv-badge small{display:block;font-weight:400;letter-spacing:0;text-transform:none;opacity:.85;margin-top:2px}
html{scroll-behavior:auto}
</style>
</head>
<body class="${bodyClass}">
${pageHtml}
<div class="pv-badge">Preview copy<small>Built ${stamp}. Forms, downloads, and the newsletter signup activate when the site goes live.</small></div>
<script>var PV_ASSETS=${JSON.stringify(assets)};</script>
<script>${script}</script>
</body>
</html>`;

mkdirSync("preview", { recursive: true });
const file = "preview/Detachment-725-Website-Preview.html";
writeFileSync(file, html);
console.log(`${file}: ${pages.length} pages, ${(Buffer.byteLength(html) / 1024 / 1024).toFixed(1)} MB`);
