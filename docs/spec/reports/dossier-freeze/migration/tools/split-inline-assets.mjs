import { mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

const fileLimit = 4 * 1024 ** 2;
const bundleLimit = 16 * 1024 ** 2;
const fileCountLimit = 120;
const imageUri = /data:image\/(webp|png|jpeg|gif);base64,([a-z0-9+/]+={0,2})/gi;
const archiveDate = new Date('2000-01-01T00:00:00Z');
const imageHeaders = {
  webp: (bytes) => bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP',
  png: (bytes) => bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a',
  jpeg: (bytes) => bytes.subarray(0, 3).toString('hex') === 'ffd8ff',
  gif: (bytes) => /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)),
};

function prepareLotAiText(html) {
  const wrapper = /^<!doctype html><html><head><meta charset=utf8><meta name=viewport[^>]*>(<style>[^<]*<\/style>)<\/head><body>\s*(<!doctype html>\s*<html lang="fr"><head>)(<meta http-equiv="Content-Security-Policy"[^>]*>)([\s\S]*<\/body><\/html>)\s*<\/body><\/html>\s*$/;
  return html.replace(wrapper, (_, wrapperStyle, head, policy, document) =>
    head + policy.replace('img-src data: blob:', "img-src 'self' data:") + wrapperStyle + document,
  )
    .replaceAll(/#reference-%2Fhome%2F[^%]+%2Fsrc%2Fradar-immobilier%2F/gi, '#reference-')
    .replaceAll(/#reference-%2Fhome%2F[^%]+%2F\.codex%2Fskills%2F/gi, '#reference-')
    .replace(/\/home\/[^/]+\/src\/radar-immobilier(?=\. HEAD observé)/g, 'radar-immobilier')
    .replaceAll('calibration Steve30', 'calibration sur 30 villes de Chaperon Immobilier')
    .replaceAll('Charperon immobilier (carte-steve)', 'Chaperon Immobilier')
    .replaceAll(/refonte\/preuves-steve\//g, '')
    .replaceAll('docs/spec/input/carte-steve', 'Carte de Chaperon Immobilier');
}

function listFiles(directory, base = directory) {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return listFiles(path, base);
    if (!entry.isFile()) throw new Error(`Unexpected entry: ${path}`);
    return relative(base, path);
  });
}

const [source, target, profile, ...extra] = process.argv.slice(2);
if (!source || !target || (profile !== undefined && profile !== '--lotai') || extra.length) {
  throw new Error('Usage: node split-inline-assets.mjs SOURCE.html OUTPUT_DIR [--lotai]');
}

const files = new Map();
const sourceHtml = readFileSync(source, 'utf8');
const preparedHtml = profile === '--lotai' ? prepareLotAiText(sourceHtml) : sourceHtml;
const html = preparedHtml.replace(imageUri, (_, mediaSubtype, encoded) => {
  const format = mediaSubtype.toLowerCase();
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, '') || !imageHeaders[format](bytes)) {
    throw new Error(`Invalid inline ${format} image at position ${files.size + 1}`);
  }
  const number = String(files.size + 1).padStart(2, '0');
  const path = `images/${number}.${format === 'jpeg' ? 'jpg' : format}`;
  files.set(path, bytes);
  return `./${path}`;
});

if (/data:image\/|data:[^,\s"'<>]*,[^\s"'<>]{65536}/i.test(html)) {
  throw new Error('An unsupported inline image or large data URI remains');
}
files.set('index.html', Buffer.from(html));
const total = [...files.values()].reduce((sum, bytes) => sum + bytes.length, 0);
if (files.size >= fileCountLimit || total >= bundleLimit) {
  throw new Error(`Bundle exceeds its limits: ${files.size} files, ${total} bytes`);
}
for (const [path, bytes] of files) {
  if (bytes.length >= fileLimit) throw new Error(`${path} exceeds its limit: ${bytes.length} bytes`);
}

mkdirSync(target, { recursive: true });
for (const path of listFiles(target)) {
  if (!files.has(path)) throw new Error(`Unexpected existing file in output directory: ${path}`);
}
for (const [path, bytes] of files) {
  const destination = join(target, path);
  mkdirSync(dirname(destination), { recursive: true });
  writeFileSync(destination, bytes);
  utimesSync(destination, archiveDate, archiveDate);
}
console.log(`${files.size} files, ${total} bytes`);
