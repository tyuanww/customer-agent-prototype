import { pathToFileURL } from 'node:url';

/** A revision gets a new release identity while preserving the installed product version. */
export function parseProductReleaseTag(tag) {
  const match = typeof tag === 'string' && /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:-r([1-9]\d*))?$/u.exec(tag);
  const revision = match && match[2] !== undefined ? Number(match[2]) : 1;
  if (!match || !match[1].split('.').every(part => Number.isSafeInteger(Number(part)))
      || !Number.isSafeInteger(revision) || (match[2] !== undefined && revision < 2)) {
    throw new Error('unexpected release tag; expected vX.Y.Z or vX.Y.Z-rN with N >= 2');
  }
  return { tag, version: match[1], revision };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(parseProductReleaseTag(process.argv[2]).version);
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
