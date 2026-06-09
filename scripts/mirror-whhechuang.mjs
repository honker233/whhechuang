import { createHash } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";

const ORIGIN = "http://www.whhechuang.cn";
const HOST = new URL(ORIGIN).host;
const OUT_DIR = path.resolve("whhechuang-static");
const VISIT_TOKEN = "5379e2732b68c437f64c7a287afadc87";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/136.0 Safari/537.36";

const PAGE_LIMIT = 500;
const ASSET_LIMIT = 5000;
const pageQueue = [];
const assetQueue = [];
const seenPages = new Set();
const seenAssets = new Set();
const downloadedPages = new Map();
const downloadedAssets = new Map();
const failed = [];

function toUrl(raw, base = ORIGIN) {
  if (!raw || typeof raw !== "string") return null;
  let value = raw.trim();
  if (
    !value ||
    value.startsWith("#") ||
    /^(mailto|tel|javascript|data|sms|weixin):/i.test(value)
  ) {
    return null;
  }
  if (value.startsWith("//")) value = `http:${value}`;
  try {
    const url = new URL(value, base);
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function normalizePageUrl(url) {
  const copy = new URL(url.href);
  copy.hash = "";
  if ((copy.pathname === "/" || copy.pathname.endsWith("/")) && !copy.search) {
    copy.pathname = copy.pathname.replace(/\/+$/, "/");
  }
  return copy.href;
}

function isInternal(url) {
  return url.host === HOST;
}

function looksLikePage(url, contentType = "") {
  if (!isInternal(url)) return false;
  if (/text\/html/i.test(contentType)) return true;
  if (url.search && /search\.php$/i.test(url.pathname)) return true;
  if (url.pathname.endsWith("/")) return true;
  return /\.(html?|php)$/i.test(url.pathname) || !path.posix.extname(url.pathname);
}

function stripDefaultPort(host) {
  return host.replace(/:80$|:443$/g, "");
}

function safeSegment(segment) {
  return decodeURIComponent(segment)
    .replace(/[<>:"\\|?*\u0000-\u001f]/g, "_")
    .replace(/\s+/g, " ")
    .trim();
}

function hashQuery(search) {
  return createHash("sha1").update(search).digest("hex").slice(0, 10);
}

function pageRelPath(url) {
  if (/browse\.php$/i.test(url.pathname)) {
    return `browse__q_${hashQuery(url.search)}.js`;
  }
  if (/search\.php$/i.test(url.pathname)) {
    return "search.html";
  }

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === "/" || pathname.endsWith("/")) {
    pathname = `${pathname.replace(/\/+$/, "")}/index.html`;
  } else if (!path.posix.extname(pathname)) {
    pathname = `${pathname}/index.html`;
  }

  const parts = pathname.split("/").filter(Boolean).map(safeSegment);
  let rel = parts.join("/");
  if (!rel) rel = "index.html";

  if (url.search && !/search\.php$/i.test(url.pathname)) {
    const ext = path.posix.extname(rel) || ".html";
    const base = rel.slice(0, -ext.length);
    rel = `${base}__q_${hashQuery(url.search)}${ext}`;
  }
  return rel;
}

function assetRelPath(url) {
  const host = stripDefaultPort(url.host);
  let pathname = decodeURIComponent(url.pathname);
  if (!pathname || pathname.endsWith("/")) pathname += "index";

  const ext = path.posix.extname(pathname);
  const dir = path.posix.dirname(pathname);
  const name = path.posix.basename(pathname, ext || undefined);
  const query = url.search ? `__q_${hashQuery(url.search)}` : "";
  const filename = `${safeSegment(name) || "asset"}${query}${ext || ""}`;
  const parts = dir.split("/").filter(Boolean).map(safeSegment);
  return path.posix.join("_assets", host, ...parts, filename);
}

function relativeFrom(fromRelFile, toRelPath) {
  const fromDir = path.posix.dirname(fromRelFile);
  let rel = path.posix.relative(fromDir, toRelPath);
  if (!rel.startsWith(".")) rel = `./${rel}`;
  return rel;
}

function queuePage(url) {
  if (!isInternal(url)) return;
  const key = normalizePageUrl(url);
  if (seenPages.has(key) || seenPages.size >= PAGE_LIMIT) return;
  seenPages.add(key);
  pageQueue.push(url);
}

function queueAsset(url) {
  if (!/\./.test(url.hostname) && !isInternal(url)) return;
  const key = url.href;
  if (seenAssets.has(key) || seenAssets.size >= ASSET_LIMIT) return;
  seenAssets.add(key);
  assetQueue.push(url);
}

function isAssetAttr(attrName) {
  return /^(src|poster|data-src|data-original|data-lazy|data-url|data-standard|data-thumb|data-large|href)$/i.test(attrName);
}

function tagNameOf(tag) {
  return tag.match(/^<\/?\s*([a-z0-9:-]+)/i)?.[1]?.toLowerCase() || "";
}

function isHrefAsset(tagName, tag) {
  if (tagName === "link") {
    return /\brel\s*=\s*(["'])[^"']*(stylesheet|preload|icon|shortcut icon)[^"']*\1/i.test(tag);
  }
  if (tagName !== "a") return false;
  return /\b(data-lightbox|download)\b/i.test(tag) || /\bclass\s*=\s*(["'])[^"']*\b(easyzoom|slick-item|img)\b[^"']*\1/i.test(tag);
}

function looksLikeAssetUrl(url) {
  return /\.(?:avif|bmp|css|csv|docx?|eot|gif|ico|jpe?g|js|json|map|mp3|mp4|pdf|png|svg|ttf|txt|webp|woff2?|xlsx?|xml)(?:$|\?)/i.test(
    url.pathname + url.search
  );
}

function extractSrcset(value, base) {
  for (const part of value.split(",")) {
    const candidate = part.trim().split(/\s+/)[0];
    const url = toUrl(candidate, base);
    if (url) queueAsset(url);
  }
}

function eachHtmlTag(html, callback) {
  for (const match of html.matchAll(/<!--[\s\S]*?-->|<[^>]+>/g)) {
    const tag = match[0];
    if (!tag.startsWith("<!--")) callback(tag);
  }
}

function replaceHtmlTags(html, callback) {
  return html.replace(/<!--[\s\S]*?-->|<[^>]+>/g, (tag) => {
    if (tag.startsWith("<!--")) return tag;
    return callback(tag);
  });
}

function extractUrlsFromHtml(html, pageUrl) {
  const base = pageUrl.href;

  eachHtmlTag(html, (tag) => {
    const tagName = tagNameOf(tag);
    for (const match of tag.matchAll(/\b(?:href|src|poster|data-src|data-original|data-lazy|data-url|data-standard|data-thumb|data-large|action)\s*=\s*(["'])(.*?)\1/gis)) {
      const attr = match[0].split("=")[0].trim().toLowerCase();
      const value = match[2];
      const url = toUrl(value, base);
      if (!url) continue;

      if (isInternal(url) && (attr === "href" || attr === "action") && looksLikePage(url)) {
        queuePage(url);
      } else if (attr !== "href" && isAssetAttr(attr)) {
        if (isInternal(url) && looksLikePage(url)) queuePage(url);
        else queueAsset(url);
      } else if (attr === "href" && (isHrefAsset(tagName, tag) || looksLikeAssetUrl(url))) {
        queueAsset(url);
      }
    }

    for (const match of tag.matchAll(/\bsrcset\s*=\s*(["'])(.*?)\1/gis)) {
      extractSrcset(match[2], base);
    }

    for (const match of tag.matchAll(/\bstyle\s*=\s*(["'])(.*?)\1/gis)) {
      for (const urlMatch of match[2].matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gis)) {
        const url = toUrl(urlMatch[2], base);
        if (url) queueAsset(url);
      }
    }
  });

  for (const match of html.matchAll(/<style\b[^>]*>([\s\S]*?)<\/style>/gis)) {
    extractUrlsFromCss(match[1], pageUrl);
  }
}

function extractUrlsFromCss(css, cssUrl) {
  const base = cssUrl.href;
  for (const match of css.matchAll(/@import\s+(?:url\()?["']?([^"')\s;]+)["']?\)?/gis)) {
    const url = toUrl(match[1], base);
    if (url) queueAsset(url);
  }
  for (const match of css.matchAll(/url\(\s*(["']?)(.*?)\1\s*\)/gis)) {
    const url = toUrl(match[2], base);
    if (url) queueAsset(url);
  }
}

function rewriteCss(css, cssUrl, cssRelFile) {
  return css
    .replace(/@import\s+(url\()?["']?([^"')\s;]+)["']?(\)?)\s*([^;]*);/gis, (full, open, raw, close, rest) => {
      const url = toUrl(raw, cssUrl.href);
      if (!url) return full;
      const targetRel = assetRelPath(url);
      queueAsset(url);
      return `@import url("${relativeFrom(cssRelFile, targetRel)}") ${rest || ""};`;
    })
    .replace(/url\(\s*(["']?)(.*?)\1\s*\)/gis, (full, quote, raw) => {
      const url = toUrl(raw, cssUrl.href);
      if (!url) return full;
      const targetRel = assetRelPath(url);
      queueAsset(url);
      return `url("${relativeFrom(cssRelFile, targetRel)}")`;
    });
}

function rewriteSrcset(value, pageUrl, pageRelFile) {
  return value
    .split(",")
    .map((part) => {
      const pieces = part.trim().split(/\s+/);
      const url = toUrl(pieces[0], pageUrl.href);
      if (!url) return part;
      queueAsset(url);
      pieces[0] = relativeFrom(pageRelFile, assetRelPath(url));
      return pieces.join(" ");
    })
    .join(", ");
}

function rewriteAnyUrl(raw, pageUrl, pageRelFile) {
  const url = toUrl(raw, pageUrl.href);
  if (!url) return raw;

  if (isInternal(url) && looksLikePage(url)) {
    queuePage(url);
    return relativeFrom(pageRelFile, pageRelPath(url));
  }

  queueAsset(url);
  return relativeFrom(pageRelFile, assetRelPath(url));
}

function rewriteHtml(html, pageUrl, pageRelFile) {
  let out = replaceHtmlTags(html, (tag) => {
    const tagName = tagNameOf(tag);
    return tag
      .replace(
        /\b(href|src|poster|data-src|data-original|data-lazy|data-url|data-standard|data-thumb|data-large|action)\s*=\s*(["'])(.*?)\2/gis,
        (full, attr, quote, raw) => {
          const lower = attr.toLowerCase();
          const url = toUrl(raw, pageUrl.href);
          if (!url) return full;
          if (isInternal(url) && looksLikePage(url) && (lower === "href" || lower === "action")) {
            queuePage(url);
            return `${attr}=${quote}${relativeFrom(pageRelFile, pageRelPath(url))}${quote}`;
          }
          if (lower !== "href" && isAssetAttr(lower)) {
            return `${attr}=${quote}${rewriteAnyUrl(raw, pageUrl, pageRelFile)}${quote}`;
          }
          if (lower === "href" && (isHrefAsset(tagName, tag) || looksLikeAssetUrl(url))) {
            queueAsset(url);
            return `${attr}=${quote}${relativeFrom(pageRelFile, assetRelPath(url))}${quote}`;
          }
          return full;
        }
      )
      .replace(/\bsrcset\s*=\s*(["'])(.*?)\1/gis, (full, quote, raw) => {
        return `srcset=${quote}${rewriteSrcset(raw, pageUrl, pageRelFile)}${quote}`;
      })
      .replace(/\bstyle\s*=\s*(["'])(.*?)\1/gis, (full, quote, raw) => {
        const rewritten = raw.replace(/url\(\s*(["']?)(.*?)\1\s*\)/gis, (urlFull, urlQuote, urlRaw) => {
          const url = toUrl(urlRaw, pageUrl.href);
          if (!url) return urlFull;
          queueAsset(url);
          return `url("${relativeFrom(pageRelFile, assetRelPath(url))}")`;
        });
        return `style=${quote}${rewritten}${quote}`;
      });
  });

  out = out.replace(/<style\b([^>]*)>([\s\S]*?)<\/style>/gis, (full, attrs, css) => {
    return `<style${attrs}>${rewriteCss(css, pageUrl, pageRelFile)}</style>`;
  });

  out = out.replace(
    /(<script\b[^>]*>\s*var\s+config\s*=\s*\{[\s\S]*?homeUrl:\s*)(["'])(https?:\/\/www\.whhechuang\.cn\/?)\2/gis,
    `$1$2./$2`
  );

  out = out.replace(
    /<script>\s*var map = new BMapGL\.Map\('container_map'\);([\s\S]*?)map\.addOverlay\(marker\);\s*<\/script>/,
    (full, rest) => `<script>
    if (window.BMapGL && document.getElementById('container_map')) {
        var map = new BMapGL.Map('container_map');${rest}map.addOverlay(marker);
    }
</script>`
  );

  out = out.replace(
    /\s*\$\.get\('recode\.php\?href='\s*\+\s*href,\s*function\s*\(\)\s*\{\s*\}\);?/g,
    "\n        // Local mirror: analytics request disabled."
  );

  return out;
}

async function fetchBuffer(url) {
  let lastError;
  let visitToken = VISIT_TOKEN;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(url.href, {
        redirect: "follow",
        headers: {
          "user-agent": USER_AGENT,
          cookie: `visitToken=${visitToken}`,
          referer: ORIGIN + "/",
          accept: "*/*",
        },
      });
      const contentType = response.headers.get("content-type") || "";
      const arrayBuffer = await response.arrayBuffer();
      const buffer = Buffer.from(arrayBuffer);

      if (response.status === 319) {
        const body = buffer.toString("utf8");
        const token = body.match(/md5_hash\s*=\s*['"]([^'"]+)['"]/)?.[1];
        if (token && token !== visitToken) {
          visitToken = token;
          continue;
        }
      }

      return {
        ok: response.ok,
        status: response.status,
        contentType,
        buffer,
        finalUrl: response.url,
      };
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 500));
    }
  }
  throw lastError;
}

async function save(relPath, data) {
  const absPath = path.join(OUT_DIR, relPath);
  await mkdir(path.dirname(absPath), { recursive: true });
  await writeFile(absPath, data);
}

async function crawlSitemap() {
  const sitemap = new URL("/sitemap.xml", ORIGIN);
  const result = await fetchBuffer(sitemap);
  const xml = result.buffer.toString("utf8");
  for (const match of xml.matchAll(/<loc>(.*?)<\/loc>/gis)) {
    const url = toUrl(match[1], ORIGIN);
    if (url && isInternal(url)) queuePage(url);
  }
  await save("sitemap.xml", xml);
}

async function processPage(url) {
  const result = await fetchBuffer(url);
  const rel = pageRelPath(url);
  if (!result.ok) {
    failed.push({ url: url.href, status: result.status, type: "page" });
    return;
  }

  const html = result.buffer.toString("utf8");
  extractUrlsFromHtml(html, url);
  const rewritten = rewriteHtml(html, url, rel);
  await save(rel, rewritten);
  downloadedPages.set(normalizePageUrl(url), { rel, bytes: Buffer.byteLength(rewritten) });
}

async function processAsset(url) {
  const rel = assetRelPath(url);
  let result;
  try {
    result = await fetchBuffer(url);
  } catch (error) {
    failed.push({ url: url.href, status: error?.code || error?.message || "ERR", type: "asset" });
    return;
  }
  if (!result.ok) {
    failed.push({ url: url.href, status: result.status, type: "asset" });
    return;
  }

  const isCss =
    /text\/css/i.test(result.contentType) || /\.css(?:$|\?)/i.test(url.pathname + url.search);
  if (isCss) {
    const css = result.buffer.toString("utf8");
    extractUrlsFromCss(css, url);
    const rewritten = rewriteCss(css, url, rel);
    await save(rel, rewritten);
  } else if (/javascript|ecmascript/i.test(result.contentType) || /\.m?js(?:$|\?)/i.test(url.pathname + url.search)) {
    const js = result.buffer
      .toString("utf8")
      .replace(/config\.homeUrl\s*\+\s*["']search\.php\?wd=["']\s*\+\s*value/g, 'config.homeUrl + "search.html?wd=" + value');
    await save(rel, js);
  } else {
    await save(rel, result.buffer);
  }
  downloadedAssets.set(url.href, { rel, bytes: result.buffer.length });
}

async function writeIndexHelpers() {
  const pages = [...downloadedPages.entries()].map(([url, meta]) => ({
    url,
    file: meta.rel,
    bytes: meta.bytes,
  }));
  const assets = [...downloadedAssets.entries()].map(([url, meta]) => ({
    url,
    file: meta.rel,
    bytes: meta.bytes,
  }));
  const manifest = {
    mirroredAt: new Date().toISOString(),
    origin: ORIGIN,
    pages,
    assets,
    failed,
  };
  await save("mirror-manifest.json", `${JSON.stringify(manifest, null, 2)}\n`);

  const pageLinks = pages
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((page) => `<li><a href="${page.file}">${page.file}</a> <small>${page.url}</small></li>`)
    .join("\n");
  await save(
    "_mirror-pages.html",
    `<!doctype html>
<meta charset="utf-8">
<title>whhechuang mirror pages</title>
<style>
body{font:14px/1.6 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;margin:32px;color:#1f2937}
a{color:#0f766e}small{color:#6b7280}
</style>
<h1>whhechuang mirror pages</h1>
<p>Mirrored from ${ORIGIN}. Pages: ${pages.length}. Assets: ${assets.length}. Failed: ${failed.length}.</p>
<ul>${pageLinks}</ul>
`
  );
}

async function writeMapFallback() {
  const rel = "admin/assets/ueditor/dialogs/map/show.html";
  const content = `<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>百度地图API自定义地图</title>
    <style>
        html,body,#dituContent{margin:0;width:100%;height:100%;overflow:hidden}
        .map-fallback{box-sizing:border-box;width:100%;height:100%;min-height:260px;display:flex;align-items:center;justify-content:center;background:#eef3f7;color:#335064;font:16px/1.8 "Microsoft YaHei",Arial,sans-serif;text-align:center;border:1px solid #d4e0ea}
        .map-fallback strong{display:block;color:#174a7c;font-size:18px}
    </style>
    <script type="text/javascript" src="../../../../../_assets/api.map.baidu.com/api__q_0498b96e55"></script>
</head>
<body onload="initMap();">
<div id="dituContent"></div>
<script>
function getParam(name) {
    return location.href.match(new RegExp('[?#&]' + name + '=([^?#&]+)', 'i')) ? decodeURIComponent(RegExp.$1) : '';
}
function showFallback() {
    document.getElementById('dituContent').innerHTML = '<div class="map-fallback"><div><strong>威海合创新材料科技有限公司</strong>地址：威海市文登经济开发区漳州路8号</div></div>';
}
function initMap() {
    var widthParam = parseInt(getParam('width'), 10) || document.documentElement.clientWidth || 697;
    var heightParam = parseInt(getParam('height'), 10) || document.documentElement.clientHeight || 344;
    var centerParam = getParam('center') || '122.122796,37.235959';
    var markersParam = getParam('markers') || centerParam;
    var zoomParam = parseInt(getParam('zoom'), 10) || 15;
    var dituContent = document.getElementById('dituContent');
    dituContent.style.width = widthParam + 'px';
    dituContent.style.height = heightParam + 'px';

    if (!window.BMap) {
        showFallback();
        return;
    }
    try {
        var centerArr = centerParam.split(',');
        var markersArr = markersParam.split(',');
        var map = new BMap.Map('dituContent');
        var point = new BMap.Point(parseFloat(centerArr[0]), parseFloat(centerArr[1]));
        map.centerAndZoom(point, zoomParam);
        map.enableDragging();
        map.enableScrollWheelZoom();
        map.enableDoubleClickZoom();
        map.enableKeyboard();
        map.addControl(new BMap.NavigationControl({anchor: BMAP_ANCHOR_TOP_LEFT, type: BMAP_NAVIGATION_CONTROL_LARGE}));
        map.addControl(new BMap.OverviewMapControl({anchor: BMAP_ANCHOR_BOTTOM_RIGHT, isOpen: 1}));
        map.addControl(new BMap.ScaleControl({anchor: BMAP_ANCHOR_BOTTOM_LEFT}));
        var markerPoint = new BMap.Point(parseFloat(markersArr[0]), parseFloat(markersArr[1]));
        map.addOverlay(new BMap.Marker(markerPoint));
    } catch (error) {
        showFallback();
    }
}
</script>
</body>
</html>
`;
  await save(rel, content);
}

async function main() {
  await rm(OUT_DIR, { recursive: true, force: true });
  await mkdir(OUT_DIR, { recursive: true });

  queuePage(new URL("/", ORIGIN));
  await crawlSitemap();

  while (pageQueue.length) {
    const url = pageQueue.shift();
    await processPage(url);
    while (assetQueue.length) {
      const asset = assetQueue.shift();
      await processAsset(asset);
    }
  }

  while (assetQueue.length) {
    const asset = assetQueue.shift();
    await processAsset(asset);
  }

  await writeIndexHelpers();
  await writeMapFallback();
  console.log(
    `Done. pages=${downloadedPages.size} assets=${downloadedAssets.size} failed=${failed.length} out=${OUT_DIR}`
  );
  if (failed.length) {
    console.log("Failures:");
    for (const item of failed.slice(0, 30)) {
      console.log(`- ${item.type} ${item.status || "ERR"} ${item.url}`);
    }
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
