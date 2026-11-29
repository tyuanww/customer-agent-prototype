#!/usr/bin/env node
/**
 * Publish the current release on the official download page.
 *
 * The `gh-pages` branch is a hand-maintained static page with the version and
 * every asset URL hard-coded in `index.html` / `windows.html`. Nothing rewrote
 * them before, so the site silently lagged the GitHub Release. This script is
 * the missing step: it derives every value from one Release and rewrites the
 * two pages, or fails loudly when the release does not match what the page
 * expects.
 *
 * Values come from the Release, never from the page, so a stale page can only
 * be stale, not wrong. That only holds while every rewrite is accounted for: the
 * script also refuses to publish a page it cannot fully recognise, and refuses
 * to move the page backwards to an older release.
 *
 * Usage (from a `gh-pages` checkout, or its worktree):
 *   node scripts/update-download-page.mjs --dir <gh-pages dir> --from-release v0.3.25
 *   node scripts/update-download-page.mjs --dir <gh-pages dir> --manifest manifest.json
 *   node scripts/update-download-page.mjs --dir <gh-pages dir> --manifest -   # stdin
 *   node scripts/update-download-page.mjs --dir <gh-pages dir> --check       # fail if stale
 *
 * Options:
 *   --version-out <file>   write the version the Release resolved to
 *   --allow-downgrade      permit publishing an older release over a newer page
 *
 * The `--manifest` path takes the shape `manifestFromRelease` returns, which is
 * what the tests feed in so no test touches the network.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseProductReleaseTag } from './product-release-tag.mjs';

export const RELEASE_REPO = 'tyuanww/customer-agent-prototype';
export const PUBLISHED_PLATFORMS = Object.freeze(['win', 'mac']);

/** Known package families, including assets retained by older releases. */
const PLATFORM_MATCHERS = Object.freeze([
  ['win', /win-x64/u, /\.exe$/u],
  ['mac', /mac-universal/u, /\.dmg$/u],
  ['linux', /linux-x86_64/u, /\.AppImage$/u],
]);

/** The page shows MiB with an "MB" label: 91_430_255 -> "87.2". */
const BYTES_PER_MB = 1024 * 1024;

const RELEASE_BASE = `https://github.com/${RELEASE_REPO}/releases/download`;

/**
 * Which platform slot an asset name fills, or null for assets the page does not
 * link (for example the macOS `.zip` that ships alongside the `.dmg`).
 */
export function platformOf(assetName) {
  const name = String(assetName);
  for (const [platform, family, extension] of PLATFORM_MATCHERS) {
    if (family.test(name) && extension.test(name)) return platform;
  }
  return null;
}

/** Bytes to the one-decimal MiB string the page prints. */
export function formatSizeMb(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`invalid asset size: ${String(bytes)}`);
  return (value / BYTES_PER_MB).toFixed(1);
}

/** Release timestamp to the page's unpadded `2026年9月29日` (Asia/Shanghai). */
export function formatDateZh(iso) {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) throw new Error(`invalid release timestamp: ${String(iso)}`);
  const part = (type) =>
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
    })
      .formatToParts(date)
      .find((entry) => entry.type === type)?.value;
  return `${part('year')}年${part('month')}月${part('day')}日`;
}

/**
 * Normalise a `gh release view --json tagName,publishedAt,isDraft,isPrerelease,assets` payload into
 * the manifest the renderer consumes. Missing required assets, duplicate
 * platform assets, and invalid SHA-256 digests stop publication.
 */
export function manifestFromRelease(release) {
  if (!release || typeof release !== 'object') throw new Error('release payload must be an object');
  const { tag, version } = parseProductReleaseTag(release.tagName);
  if (release.isDraft !== false || release.isPrerelease !== false) {
    throw new Error(`release v${version} must be a published stable release`);
  }

  const assets = {};
  for (const asset of release.assets ?? []) {
    const platform = platformOf(asset.name);
    if (!platform) continue;
    if (assets[platform]) {
      throw new Error(`release v${version} has multiple ${platform} assets: ${assets[platform].name}, ${asset.name}`);
    }
    const sha256 = String(asset.digest ?? '').replace(/^sha256:/u, '');
    if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error(`asset ${asset.name} has no sha256 digest`);
    assets[platform] = { name: asset.name, bytes: asset.size, sha256 };
  }
  for (const platform of PUBLISHED_PLATFORMS) {
    if (!assets[platform]) throw new Error(`release v${version} is missing its ${platform} asset`);
  }
  return { version, tag, date: formatDateZh(release.publishedAt), assets };
}

function releaseIdentity(manifest) {
  const identity = parseProductReleaseTag(manifest.tag ?? `v${manifest.version}`);
  if (identity.version !== manifest.version) throw new Error('release tag disagrees with the manifest product version');
  return identity;
}

/**
 * Replace the first match inside the `id="<panelId>"` block, or throw when that
 * block is gone or does not carry the expected markup. The region stops at the
 * next panel, so a broken early panel fails instead of silently editing a later
 * one.
 */
function replaceAfterId(html, panelId, pattern, replacement, label) {
  const liveMarkup = maskComments(html);
  const anchor = liveMarkup.indexOf(`id="${panelId}"`);
  if (anchor === -1) throw new Error(`download page is missing the ${panelId} panel`);
  const boundary = liveMarkup.indexOf('id="panel-', anchor + 1);
  const end = boundary === -1 ? html.length : boundary;
  const match = pattern.exec(liveMarkup.slice(anchor, end));
  if (!match) throw new Error(`${panelId}: could not find ${label}`);
  const offset = anchor + match.index;
  return html.slice(0, offset) + replacement + html.slice(offset + match[0].length);
}

/**
 * Any release download URL, whichever repository hosts it. Owner and repository
 * are captured rather than hard-coded: anchoring on the expected repository made
 * a page pointing anywhere else simply not match, so the URL rewrite vanished
 * without a word.
 */
const RELEASE_URL = /https:\/\/github\.com\/([^/\s"'<>]+)\/([^/\s"'<>]+)\/releases\/download\/v([^/\s"'<>]+)\/([^/\s"'<>]+)/gu;
const COMMENTS = /(<!--[\s\S]*?-->)/gu;

function maskComments(html) {
  return html.replace(COMMENTS, comment => ' '.repeat(comment.length));
}

/** The versions a page mentions. A page should describe exactly one release. */
const PAGE_VERSIONS = /\bv(\d+\.\d+\.\d+)\b/gu;

/**
 * Rewrite everything both pages share: release asset URLs, version strings, and
 * the `Demo-<version>-` filename prefix. The asset URL is authoritative — the
 * version inside it comes from the release, not from string surgery.
 *
 * `required` lists the published platforms the page has to link. A page that
 * still links a retired platform fails closed instead of retaining a stale
 * download. Everything is checked before anything is written.
 */
function applyReleaseIdentity(html, manifest, required) {
  const { tag } = releaseIdentity(manifest);
  const versions = new Set(maskComments(html).match(PAGE_VERSIONS) ?? []);
  if (versions.size > 1) {
    throw new Error(`page carries more than one version: ${[...versions].sort().join(', ')}`);
  }

  const seen = new Set();
  const rewriteUrl = (_match, owner, repo, _version, oldName) => {
    if (`${owner}/${repo}` !== RELEASE_REPO) {
      throw new Error(`page links a release on ${owner}/${repo}, but this script publishes ${RELEASE_REPO}`);
    }
    const platform = platformOf(oldName);
    if (!platform) throw new Error(`page links an asset this script cannot map: ${oldName}`);
    if (!required.includes(platform)) {
      throw new Error(`page links the unsupported ${platform} platform`);
    }
    seen.add(platform);
    return `${RELEASE_BASE}/${tag}/${manifest.assets[platform].name}`;
  };
  const rewritten = html.split(COMMENTS).map((part, index) => index % 2 === 0
    ? part.replace(RELEASE_URL, rewriteUrl)
      .replace(PAGE_VERSIONS, `v${manifest.version}`)
      .replace(/Demo-\d+\.\d+\.\d+-/gu, `Demo-${manifest.version}-`)
    : part).join('');

  if (seen.size === 0) throw new Error('page links no release asset at all');
  for (const platform of required) {
    if (!seen.has(platform)) throw new Error(`page no longer links the ${platform} asset`);
  }

  return rewritten;
}

/** The `data-copy` chip: full digest in the attribute, `first8…last8` as text. */
function digestChip(sha256) {
  return { full: sha256, short: `${sha256.slice(0, 8)}…${sha256.slice(-8)}` };
}

// Keep this prerequisite next to the button, including for keyboard and screen reader users.
const MAC_SETUP_ID = 'mac-production-setup';
const MAC_SETUP_TEXT = '首次连接正式环境前，请联系部署员下发连接配置。配置通过后，在软件中选择飞书登录。';
const MAC_TAGS = /<(?:a|p)\b(?:[^"'<>]|"[^"]*"|'[^']*')*>/giu;
const TAG_ATTRIBUTE = /\s+([^\s=/>"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>]+)))?/gu;

function tagAttributes(tag) {
  return [...tag.matchAll(TAG_ATTRIBUTE)].map(match => ({
    name: match[1].toLowerCase(), value: match[2] ?? match[3] ?? match[4],
    start: match.index, end: match.index + match[0].length,
  }));
}

function addMacSetupInstructions(html, macUrl) {
  const liveMarkup = maskComments(html);
  const panelStart = liveMarkup.indexOf('id="panel-mac"');
  const nextPanel = liveMarkup.indexOf('id="panel-', panelStart + 1);
  const panelEnd = nextPanel === -1 ? html.length : nextPanel;
  const inPanel = ({ start }) => start > panelStart && start < panelEnd;
  const tags = [...liveMarkup.matchAll(MAC_TAGS)].map(match => ({
    start: match.index, end: match.index + match[0].length, tag: match[0], fields: tagAttributes(match[0]),
  }));
  const links = tags.filter(tag => inPanel(tag) && /^<a\b/iu.test(tag.tag)
    && tag.fields.some(field => field.name === 'href' && field.value === macUrl));
  if (links.length !== 1) throw new Error('panel-mac: expected exactly one active Mac download link');
  const [link] = links;
  const previous = link.fields.filter(field => field.name === 'aria-describedby');
  const ids = new Set(previous.flatMap(field => field.value?.trim().split(/\s+/u).filter(Boolean) ?? []));
  ids.add(MAC_SETUP_ID);
  const tagWithoutDescriptions = previous.reduceRight((tag, field) => tag.slice(0, field.start) + tag.slice(field.end), link.tag);
  const linked = tagWithoutDescriptions.replace(/>$/u, ` aria-describedby="${[...ids].join(' ').replaceAll('"', '&quot;')}">`);

  const descriptions = tags.filter(tag => tag.fields.some(field => field.name === 'id' && field.value === MAC_SETUP_ID));
  if (descriptions.length > 1 || descriptions.some(tag => !inPanel(tag) || !/^<p\b/iu.test(tag.tag))) {
    throw new Error('panel-mac: expected one Mac setup paragraph in the panel');
  }
  const [description] = descriptions;
  const edits = [{ start: link.start, end: link.end, value: linked }];
  if (description) {
    const close = /<\/p\s*>/iu.exec(liveMarkup.slice(description.end, panelEnd));
    if (!close) throw new Error('panel-mac: Mac setup paragraph is unclosed');
    edits.push({ start: description.end, end: description.end + close.index, value: MAC_SETUP_TEXT });
  } else {
    edits.push({ start: link.start, end: link.start, value: `<p class="platform-meta" id="${MAC_SETUP_ID}">${MAC_SETUP_TEXT}</p>\n                  ` });
  }
  return edits.sort((a, b) => b.start - a.start || b.end - a.end)
    .reduce((markup, edit) => markup.slice(0, edit.start) + edit.value + markup.slice(edit.end), html);
}

/** `index.html` carries the panels, hero size, checksum chips and the date. */
export function renderIndex(html, manifest) {
  let next = applyReleaseIdentity(html, manifest, PUBLISHED_PLATFORMS);
  next = next.replace(/\d{4}年\d{1,2}月\d{1,2}日/u, manifest.date);

  const windowsSize = formatSizeMb(manifest.assets.win.bytes);
  next = next.replace(/Windows 10\+ x64 · [\d.]+ MB/u, `Windows 10+ x64 · ${windowsSize} MB`);

  for (const platform of PUBLISHED_PLATFORMS) {
    const asset = manifest.assets[platform];
    const size = formatSizeMb(asset.bytes);
    const { full, short } = digestChip(asset.sha256);
    next = replaceAfterId(
      next,
      `panel-${platform}`,
      /data-copy="[0-9a-f]{64}">SHA-256\u3000[0-9a-f]{8}…[0-9a-f]{8}/u,
      `data-copy="${full}">SHA-256\u3000${short}`,
      'checksum chip',
    );
    next = replaceAfterId(
      next,
      `panel-${platform}`,
      /下载 · [\d.]+ MB/u,
      `下载 · ${size} MB`,
      'download size',
    );
    next = replaceAfterId(
      next,
      `panel-${platform}`,
      /class="platform-meta">v[\d.]+ · [\d.]+ MB/u,
      `class="platform-meta">v${manifest.version} · ${size} MB`,
      'platform meta size',
    );
  }
  return addMacSetupInstructions(next, `${RELEASE_BASE}/${releaseIdentity(manifest).tag}/${manifest.assets.mac.name}`);
}

/** `windows.html` is a one-line redirect: identity plus the version string. */
export function renderWindows(html, manifest) {
  return applyReleaseIdentity(html, manifest, ['win']);
}

/** Numeric, not lexicographic: 0.10.0 sorts above 0.9.9. */
export function compareVersions(left, right) {
  const a = String(left).split('.').map(Number);
  const b = String(right).split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1;
  }
  return 0;
}

/** The version a page advertises right now, or null when it carries none. */
export function publishedVersion(html) {
  const match = /\bv(\d+\.\d+\.\d+)\b/u.exec(maskComments(String(html)));
  return match ? match[1] : null;
}

function publishedRelease(html) {
  const tags = new Set([...maskComments(html).matchAll(RELEASE_URL)]
    .filter(match => `${match[1]}/${match[2]}` === RELEASE_REPO)
    .map(match => `v${match[3]}`));
  if (tags.size > 1) throw new Error('page links multiple releases');
  const [tag] = tags;
  return tag ? parseProductReleaseTag(tag) : null;
}

/**
 * Rewrite the two pages in `dir`. Returns the changed file names; an already
 * current page yields an empty list, so the publish step is idempotent.
 *
 * A page that already advertises a newer release is left alone unless
 * `allowDowngrade` is set. Backfilling an old release is a supported thing to
 * do, but it must not quietly walk the official page backwards.
 */
export function updateDownloadPages({ dir, manifest, check = false, allowDowngrade = false }) {
  const target = releaseIdentity(manifest);
  const changes = [];
  const files = [
    ['index.html', renderIndex],
    ['windows.html', renderWindows],
  ];
  for (const [name, render] of files) {
    const file = path.join(dir, name);
    const before = readFileSync(file, 'utf8');
    const current = publishedRelease(before);
    const order = current ? compareVersions(target.version, current.version) || target.revision - current.revision : 0;
    if (!allowDowngrade && order < 0) {
      throw new Error(
        `${name} advertises ${current.tag}; refusing to publish the older ${target.tag}` +
          ' (pass --allow-downgrade to intend it)',
      );
    }
    const after = render(before, manifest);
    if (before === after) continue;
    changes.push({ name, file, after });
  }
  if (!check) for (const change of changes) writeFileSync(change.file, change.after);
  return changes.map(change => change.name);
}

/** `gh release view --json ...` for one tag, using the caller's GH_TOKEN. */
export function fetchRelease(tag) {
  const stdout = execFileSync(
    'gh',
    ['release', 'view', tag, '--repo', RELEASE_REPO, '--json', 'tagName,publishedAt,isDraft,isPrerelease,assets'],
    { encoding: 'utf8' },
  );
  return JSON.parse(stdout);
}

function parseArgs(argv) {
  const options = {
    dir: process.cwd(),
    check: false,
    allowDowngrade: false,
    fromRelease: null,
    manifest: null,
    versionOut: null,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--check') options.check = true;
    else if (flag === '--allow-downgrade') options.allowDowngrade = true;
    else if (flag === '--dir') options.dir = argv[++index];
    else if (flag === '--from-release') options.fromRelease = argv[++index];
    else if (flag === '--manifest') options.manifest = argv[++index];
    else if (flag === '--version-out') options.versionOut = argv[++index];
    else throw new Error(`unknown argument: ${flag}`);
  }
  return options;
}

function loadManifest(options) {
  if (options.manifest) {
    const raw = options.manifest === '-' ? readFileSync(0, 'utf8') : readFileSync(options.manifest, 'utf8');
    return JSON.parse(raw);
  }
  if (options.fromRelease) {
    const tag = parseProductReleaseTag(options.fromRelease).tag;
    const manifest = manifestFromRelease(fetchRelease(tag));
    if (manifest.tag !== tag) throw new Error('resolved release tag does not match the requested tag');
    return manifest;
  }
  throw new Error('pass --from-release <tag> or --manifest <file|->');
}

function main(argv) {
  const options = parseArgs(argv);
  const manifest = loadManifest(options);
  const changes = updateDownloadPages({
    dir: options.dir,
    manifest,
    check: options.check,
    allowDowngrade: options.allowDowngrade,
  });
  // Written after the rewrite, so the file never records a version that failed
  // to publish. The workflow commits this value rather than the raw tag.
  if (options.versionOut) writeFileSync(options.versionOut, `${manifest.version}\n`);
  const size = Object.values(manifest.assets)
    .map((asset) => `${asset.name} ${formatSizeMb(asset.bytes)} MB`)
    .join(', ');
  if (changes.length === 0) {
    process.stdout.write(`download page already at v${manifest.version} (${size})\n`);
    return;
  }
  if (options.check) {
    process.stderr.write(`download page is stale, run without --check: ${changes.join(', ')}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(`download page -> v${manifest.version} (${size}); updated ${changes.join(', ')}\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  }
}
