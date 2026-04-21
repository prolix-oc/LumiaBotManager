import { mkdir, readdir, readFile, rm, writeFile } from 'fs/promises';
import { basename, dirname, extname, join, relative, resolve, sep } from 'path';

const DEFAULT_SOURCE_DIR = './knowledge_documents/to_convert';
const DEFAULT_OUTPUT_DIR = './knowledge_documents/converted';

interface SourceDocument {
  sourcePath: string;
  relativePath: string;
  category: string;
  keywordSeeds: string[];
  title: string;
  content: string;
  outputPath: string;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const shouldCleanOutput = !args.includes('--no-clean');
  const positionalArgs = args.filter((arg) => !arg.startsWith('--'));
  const sourceDir = resolve(positionalArgs[0] || DEFAULT_SOURCE_DIR);
  const outputDir = resolve(positionalArgs[1] || DEFAULT_OUTPUT_DIR);
  const sourceFiles = await collectMarkdownFiles(sourceDir);

  if (sourceFiles.length === 0) {
    console.log(`No markdown files found in ${sourceDir}`);
    return;
  }

  if (shouldCleanOutput) {
    await rm(outputDir, { recursive: true, force: true });
    console.log(`Cleaned ${outputDir}`);
  }

  let convertedCount = 0;
  for (const filePath of sourceFiles) {
    const document = await convertDocument(filePath, sourceDir, outputDir);
    await mkdir(dirname(document.outputPath), { recursive: true });
    await writeFile(document.outputPath, serializeFrontmatterDocument(document), 'utf-8');
    convertedCount += 1;
    console.log(`Converted ${document.relativePath} -> ${relative(process.cwd(), document.outputPath)}`);
  }

  console.log(`Converted ${convertedCount} document${convertedCount === 1 ? '' : 's'}.`);
}

async function collectMarkdownFiles(dirPath: string): Promise<string[]> {
  const files: string[] = [];

  try {
    const entries = await readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = join(dirPath, entry.name);
      if (entry.isDirectory()) {
        files.push(...await collectMarkdownFiles(fullPath));
        continue;
      }

      if (entry.isFile() && extname(entry.name).toLowerCase() === '.md') {
        files.push(fullPath);
      }
    }
  } catch (error) {
    throw new Error(`Failed to read ${dirPath}: ${error instanceof Error ? error.message : String(error)}`);
  }

  return files;
}

async function convertDocument(filePath: string, sourceDir: string, outputDir: string): Promise<SourceDocument> {
  const rawContent = await readFile(filePath, 'utf-8');
  const relativePath = relative(sourceDir, filePath);
  const relativeSegments = relativePath.split(sep).filter(Boolean);
  const docsRelativeSegments = relativeSegments[0] === 'docs' ? relativeSegments.slice(1) : relativeSegments;
  const pathSegmentsWithoutFile = docsRelativeSegments.slice(0, -1);
  const primaryCategory = pathSegmentsWithoutFile[0] || 'general';
  const keywordSeeds = pathSegmentsWithoutFile.flatMap((segment) => tokenize(segment));
  const title = extractTitle(rawContent, basename(filePath, '.md'));
  const normalizedContent = normalizeMkDocsContent(rawContent, title);

  return {
    sourcePath: filePath,
    relativePath,
    category: slugify(primaryCategory),
    keywordSeeds,
    title,
    content: normalizedContent,
    outputPath: join(outputDir, relativePath),
  };
}

function extractTitle(content: string, fallback: string): string {
  const match = content.match(/^#\s+(.+)$/m);
  return match?.[1]?.trim() || humanizeSlug(fallback);
}

function normalizeMkDocsContent(content: string, title: string): string {
  const lines = content.split('\n');
  const output: string[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] || '';

    if (index === 0 && line.trim() === `# ${title}`) {
      continue;
    }

    const admonitionMatch = line.match(/^!!!\s+(\w+)(?:\s+"([^"]+)")?\s*$/);
    if (admonitionMatch) {
      const label = humanizeSlug(admonitionMatch[1] || 'note');
      const heading = admonitionMatch[2] ? `${label}: ${admonitionMatch[2]}` : label;
      output.push(`## ${heading}`);
      const block = consumeIndentedBlock(lines, index + 1);
      if (block.text) {
        output.push(normalizeMkDocsContent(block.text, ''));
      }
      index = block.nextIndex - 1;
      continue;
    }

    const tabMatch = line.match(/^===\s+"([^"]+)"\s*$/);
    if (tabMatch) {
      output.push(`## ${tabMatch[1]}`);
      const block = consumeIndentedBlock(lines, index + 1);
      if (block.text) {
        output.push(normalizeMkDocsContent(block.text, ''));
      }
      index = block.nextIndex - 1;
      continue;
    }

    if (/^---\s*$/.test(line)) {
      output.push('');
      continue;
    }

    output.push(line);
  }

  return output
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function consumeIndentedBlock(lines: string[], startIndex: number): { text: string; nextIndex: number } {
  const block: string[] = [];
  let index = startIndex;

  for (; index < lines.length; index += 1) {
    const line = lines[index] || '';
    if (line.trim() === '') {
      block.push('');
      continue;
    }

    if (/^( {4}|\t)/.test(line)) {
      block.push(line.replace(/^( {4}|\t)/, ''));
      continue;
    }

    break;
  }

  return {
    text: block.join('\n').trim(),
    nextIndex: index,
  };
}

function serializeFrontmatterDocument(document: SourceDocument): string {
  const keywords = Array.from(new Set([
    document.category,
    ...document.keywordSeeds,
    ...tokenize(document.title),
  ])).join(', ');

  return [
    '---',
    `topic: ${document.category}`,
    `title: ${escapeFrontmatter(document.title)}`,
    `keywords: ${keywords}`,
    'type: document',
    'priority: 6',
    `source_file: ${escapeFrontmatter(document.relativePath)}`,
    '---',
    '',
    document.content,
    '',
  ].join('\n');
}

function tokenize(input: string): string[] {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 1);
}

function slugify(input: string): string {
  return input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'general';
}

function humanizeSlug(input: string): string {
  return input
    .replace(/[-_]+/g, ' ')
    .replace(/\b\w/g, (character) => character.toUpperCase());
}

function escapeFrontmatter(value: string): string {
  return JSON.stringify(value);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
