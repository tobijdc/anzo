// The immutable audio store of one published spelling-bank revision: where it lives, whether it is installed, and the
// one text → URL resolution that the server, the importer's dry run and its publication check share, so an import that
// reports a bank as published cannot disagree with what the API later serves.
//
// A lookup resolves only when the store manifest maps it to a regular, non-empty file on disk. An interrupted write
// leaves a file name without its bytes; treating that as present would publish (and serve) silence, so it counts as
// missing, exactly as an absent file does.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeText } from './clips.js';

const REVISION_PATH = /^[A-Za-z0-9_-]+$/;

/** The directory key of a bank revision: a sha1-pinned legacy run keeps its own `legacy-…` course-root lookup. */
export const spellingKeyOf = (revision) => {
  const legacy = typeof revision === 'string' && /^sha1:([a-f0-9]{40})$/.exec(revision);
  return legacy ? `legacy-${legacy[1]}` : typeof revision === 'string' && REVISION_PATH.test(revision) ? revision : null;
};

/** The store directory of a revision below audio/spelling/, or null when the revision cannot name one. */
export const spellingStoreDir = (audioDir, revision) => {
  const key = spellingKeyOf(revision);
  return key ? path.join(audioDir, 'spelling', key) : null;
};

/** Whether a store directory holds a manifest (an installed store). */
export const storeInstalled = (dir) => Boolean(dir) && fs.existsSync(path.join(dir, 'manifest.json'));

/**
 * The sealed name a spelling clip gets in a store: "<track>/<hex>.mp3", where hex is an HMAC-SHA256 of the source file
 * name under the installation's naming secret. A course clip name hashes its text and public settings, so a learner could
 * hash candidate words and match the clip a round serves before grading; with this secret a clip URL reveals nothing
 * about the word. The same source file and key always give the same name (an identical re-import names the same files),
 * another key gives another name. The directory is kept, so the URL shape, caching and the store resolver are unchanged.
 */
export const spellingClipFile = (namingKey, sourceFile) => {
  const hex = crypto.createHmac('sha256', Buffer.from(namingKey, 'hex'))
    .update(`anzo:spelling:clip\u0000${sourceFile}`)
    .digest('hex')
    .slice(0, 16);
  return `${path.posix.dirname(sourceFile)}/${hex}.mp3`;
};

/**
 * The file a store manifest maps a source (course-named) clip file to: a sealed store records `files[file].sourceFile`, so
 * a later import finds a pin there even after the secret changed; a course root or a store from before the sealed names
 * keeps the source file name itself.
 */
export const storeFileForSource = (manifest, sourceFile) => {
  for (const [file, entry] of Object.entries(manifest?.files ?? {})) {
    if (entry?.sourceFile === sourceFile) return file;
  }
  return sourceFile;
};

/** A store's parsed manifest, or null when it is absent or unreadable. */
export const readStoreManifest = (dir) => {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
};

/**
 * A clip is playable only when it is a regular file with bytes. An interrupted copy or repair leaves the name behind
 * with zero (or partial) bytes; the next import must repair it instead of trusting the name.
 */
export const isPlayableClip = (file, expectedBytes) => {
  try {
    const stat = fs.statSync(file);
    return stat.isFile() && Number.isSafeInteger(expectedBytes) && expectedBytes > 0 && stat.size === expectedBytes;
  } catch {
    return false;
  }
};

/**
 * The file a manifest maps (track, speed, text) to, or null. A clause's text is arbitrary user data, so only own keys
 * count: a card word may be "__proto__", and it must not read an inherited value from the manifest object.
 */
export const manifestClip = (manifest, track, speed, text) => {
  const byText = manifest?.clips?.[track]?.[speed];
  const key = normalizeText(text);
  if (!byText || !Object.hasOwn(byText, key)) return null;
  return typeof byText[key] === 'string' && byText[key] ? byText[key] : null;
};

/**
 * The playable file of one lookup in an installed store, or null. This is the exact resolution the API serves
 * (manifest text → file, then a playable file on disk), used by the publication check too.
 */
export const resolveStoreClip = (dir, manifest, track, speed, text) => {
  const file = manifestClip(manifest, track, speed, text);
  return file && isPlayableClip(path.join(dir, file), manifest?.files?.[file]?.bytes) ? file : null;
};
