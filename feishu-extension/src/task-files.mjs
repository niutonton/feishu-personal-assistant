import { constants } from 'node:fs';
import { access, readFile, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';

const MAX_FILES = 8;
const MAX_FILE_SIZE = 512 * 1024;
const TEXT_EXTENSIONS = new Set([
  '.bash', '.c', '.cc', '.conf', '.cpp', '.css', '.csv', '.go', '.h', '.hpp',
  '.html', '.ini', '.java', '.js', '.json', '.jsx', '.kt', '.kts', '.md',
  '.mjs', '.cjs', '.mmd', '.py', '.rs', '.sh', '.sql', '.toml', '.ts', '.tsx',
  '.txt', '.xml', '.yaml', '.yml', '.zsh',
]);
const LANGUAGE_BY_EXTENSION = {
  '.bash': 'bash', '.c': 'c', '.cc': 'cpp', '.conf': 'text', '.cpp': 'cpp',
  '.css': 'css', '.csv': 'csv', '.go': 'go', '.h': 'c', '.hpp': 'cpp',
  '.html': 'html', '.ini': 'ini', '.java': 'java', '.js': 'javascript',
  '.json': 'json', '.jsx': 'jsx', '.kt': 'kotlin', '.kts': 'kotlin',
  '.md': 'markdown', '.mjs': 'javascript', '.cjs': 'javascript',
  '.mmd': 'mermaid', '.py': 'python', '.rs': 'rust', '.sh': 'bash',
  '.sql': 'sql', '.toml': 'toml', '.ts': 'typescript', '.tsx': 'tsx',
  '.txt': 'text', '.xml': 'xml', '.yaml': 'yaml', '.yml': 'yaml', '.zsh': 'zsh',
};

const normalizedReference = value => {
  const path = String(value ?? '').trim().replaceAll('\\', '/');
  if (!path.startsWith('out/') || path.includes('\0') || isAbsolute(path)) return;
  const parts = path.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return;
  const extension = extname(path).toLowerCase();
  if (!TEXT_EXTENSIONS.has(extension)) return;
  return path;
};

export function extractTaskFileReferences(result) {
  const text = String(result ?? '');
  const candidates = [];
  for (const match of text.matchAll(/`([^`\r\n]+)`/g)) candidates.push(match[1]);
  for (const match of text.matchAll(/\bout\/[A-Za-z0-9._/-]+/g)) candidates.push(match[0]);
  return [...new Set(candidates.map(normalizedReference).filter(Boolean))].slice(0, MAX_FILES);
}

async function resolveTaskFile(workspace, path) {
  const normalized = normalizedReference(path);
  if (!normalized) throw new Error('ARTIFACT_PATH_NOT_ALLOWED');
  const outputRoot = await realpath(resolve(workspace, 'out'));
  const candidate = await realpath(resolve(workspace, normalized));
  const fromRoot = relative(outputRoot, candidate);
  if (!fromRoot || fromRoot.startsWith(`..${sep}`) || fromRoot === '..' || isAbsolute(fromRoot)) {
    throw new Error('ARTIFACT_PATH_NOT_ALLOWED');
  }
  await access(candidate, constants.R_OK);
  const details = await stat(candidate);
  if (!details.isFile()) throw new Error('ARTIFACT_NOT_FILE');
  if (details.size > MAX_FILE_SIZE) throw new Error('ARTIFACT_TOO_LARGE');
  return { candidate, details, normalized };
}

export async function listTaskFiles(workspace, result) {
  const files = [];
  for (const path of extractTaskFileReferences(result)) {
    try {
      const { details, normalized } = await resolveTaskFile(workspace, path);
      const extension = extname(normalized).toLowerCase();
      files.push({
        path: normalized,
        name: basename(normalized),
        size: details.size,
        language: LANGUAGE_BY_EXTENSION[extension] ?? 'text',
      });
    } catch {}
  }
  return files;
}

export async function readTaskFile(workspace, result, path) {
  if (!extractTaskFileReferences(result).includes(path)) throw new Error('ARTIFACT_NOT_REFERENCED');
  const { candidate, details, normalized } = await resolveTaskFile(workspace, path);
  const buffer = await readFile(candidate);
  if (buffer.includes(0)) throw new Error('ARTIFACT_BINARY');
  const content = buffer.toString('utf8');
  if (content.includes('\uFFFD')) throw new Error('ARTIFACT_NOT_UTF8');
  const extension = extname(normalized).toLowerCase();
  return {
    path: normalized,
    name: basename(normalized),
    size: details.size,
    language: LANGUAGE_BY_EXTENSION[extension] ?? 'text',
    content,
  };
}
