import type {
  CodeActionsResult,
  CompletionItem,
  CompletionResult,
  DefinitionResult,
  DiagnosticsResult,
  DocumentSymbol,
  EditorLanguageId,
  EditorPosition,
  EditorVirtualFileInput,
  FormattingResult,
  HoverResult,
  LanguageConfigurationSpec,
  LanguageIntelligenceProvider,
  ReferencesResult,
} from '../types';
import { getLanguageConfiguration } from '../language.service';

const FALLBACK_LANGUAGES: readonly EditorLanguageId[] = [
  'cpp',
  'c',
  'arduino',
  'python',
  'html',
  'markdown',
  'yaml',
  'plaintext',
];

const LANGUAGE_KEYWORDS: Partial<Record<EditorLanguageId, readonly string[]>> = {
  arduino: ['setup', 'loop', 'pinMode', 'digitalWrite', 'digitalRead', 'analogRead', 'analogWrite', 'Serial', 'delay', 'millis', 'HIGH', 'LOW', 'INPUT', 'OUTPUT', 'INPUT_PULLUP', 'void', 'int', 'float', 'const', 'bool', 'return', 'if', 'else', 'for', 'while'],
  cpp: ['void', 'int', 'float', 'double', 'bool', 'char', 'const', 'constexpr', 'auto', 'class', 'struct', 'namespace', 'template', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'nullptr', 'true', 'false'],
  c: ['void', 'int', 'float', 'double', 'char', 'const', 'struct', 'typedef', 'enum', 'static', 'extern', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'NULL', 'sizeof'],
  python: ['def', 'class', 'import', 'from', 'as', 'return', 'if', 'elif', 'else', 'for', 'while', 'try', 'except', 'finally', 'with', 'async', 'await', 'True', 'False', 'None', 'print', 'len', 'range'],
  html: ['html', 'head', 'body', 'div', 'span', 'main', 'section', 'header', 'footer', 'button', 'input', 'script', 'style', 'link', 'meta'],
};

function extractLexicalIdentifiers(content: string): string[] {
  const seen = new Set<string>();
  const matches = content.match(/\b[a-zA-Z_][a-zA-Z0-9_]{1,48}\b/g) ?? [];
  for (const tok of matches) {
    seen.add(tok);
    if (seen.size >= 80) break;
  }
  return Array.from(seen);
}

function extractOutlineSymbols(
  languageId: EditorLanguageId,
  content: string
): { supported: boolean; symbols: DocumentSymbol[] } {
  const lines = content.split(/\r?\n/);
  const symbols: DocumentSymbol[] = [];

  if (languageId === 'markdown') {
    lines.forEach((line, idx) => {
      const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
      if (m) {
        const lineNum = idx + 1;
        symbols.push({
          name: m[2],
          detail: `H${m[1].length}`,
          kind: 'key',
          range: { start: { line: lineNum, column: 1 }, end: { line: lineNum, column: line.length + 1 } },
          selectionRange: { start: { line: lineNum, column: m[1].length + 2 }, end: { line: lineNum, column: line.length + 1 } },
        });
      }
    });
    return { supported: true, symbols };
  }

  if (languageId === 'python') {
    lines.forEach((line, idx) => {
      const m = /^(\s*)(?:async\s+)?(def|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/.exec(line);
      if (m) {
        const lineNum = idx + 1;
        const nameCol = line.indexOf(m[3]) + 1;
        symbols.push({
          name: m[3],
          kind: m[2] === 'class' ? 'class' : 'function',
          range: { start: { line: lineNum, column: 1 }, end: { line: lineNum, column: line.length + 1 } },
          selectionRange: { start: { line: lineNum, column: nameCol }, end: { line: lineNum, column: nameCol + m[3].length } },
        });
      }
    });
    return { supported: true, symbols };
  }

  if (languageId === 'cpp' || languageId === 'c' || languageId === 'arduino') {
    lines.forEach((line, idx) => {
      const fn = /^(?:template\s*<[^>]+>\s*)?(?:inline\s+|static\s+|const\s+)?(?:[a-zA-Z_][a-zA-Z0-9_:*&<>]*\s+)+([a-zA-Z_][a-zA-Z0-9_]*)\s*\([^;]*\)\s*\{?/.exec(line);
      const cls = /^\s*(class|struct|enum)\s+([a-zA-Z_][a-zA-Z0-9_]*)/.exec(line);
      const lineNum = idx + 1;
      if (cls) {
        const col = line.indexOf(cls[2]) + 1;
        symbols.push({
          name: cls[2],
          kind: cls[1] === 'enum' ? 'enum' : 'class',
          range: { start: { line: lineNum, column: 1 }, end: { line: lineNum, column: line.length + 1 } },
          selectionRange: { start: { line: lineNum, column: col }, end: { line: lineNum, column: col + cls[2].length } },
        });
      } else if (fn && !['if', 'for', 'while', 'switch', 'catch'].includes(fn[1])) {
        const col = line.indexOf(fn[1]) + 1;
        symbols.push({
          name: fn[1],
          kind: 'function',
          range: { start: { line: lineNum, column: 1 }, end: { line: lineNum, column: line.length + 1 } },
          selectionRange: { start: { line: lineNum, column: col }, end: { line: lineNum, column: col + fn[1].length } },
        });
      }
    });
    return { supported: true, symbols };
  }

  return { supported: false, symbols: [] };
}

/**
 * Honest fallback provider for languages without an in-process compiler or LSP daemon.
 * Never fabricates semantic type information or fake compiler diagnostics.
 */
export class FallbackLexicalLanguageProvider implements LanguageIntelligenceProvider {
  readonly id = 'fallback-lexical-provider';
  readonly supportedLanguages = FALLBACK_LANGUAGES;

  supportsLanguage(languageId: EditorLanguageId): boolean {
    return FALLBACK_LANGUAGES.includes(languageId);
  }

  getCapabilities(languageId: EditorLanguageId): LanguageConfigurationSpec['capabilities'] {
    return getLanguageConfiguration(languageId).capabilities;
  }

  getCompletions(input: {
    targetFile: EditorVirtualFileInput;
    position: EditorPosition;
  }): CompletionResult {
    const keywords = LANGUAGE_KEYWORDS[input.targetFile.languageId] ?? [];
    const identifiers = extractLexicalIdentifiers(input.targetFile.content);
    const items: CompletionItem[] = [];
    const seen = new Set<string>();

    for (const kw of keywords) {
      seen.add(kw);
      items.push({
        label: kw,
        kind: 'keyword',
        detail: `${input.targetFile.languageId} keyword`,
        insertText: kw,
      });
    }
    for (const id of identifiers) {
      if (seen.has(id)) continue;
      seen.add(id);
      items.push({
        label: id,
        kind: 'text',
        detail: 'document identifier (lexical)',
        insertText: id,
      });
    }

    return {
      supported: true,
      capabilityStatus: 'LEXICAL_ONLY',
      reason: `Lexical keyword and open-document identifier completions only; semantic LSP unavailable for ${input.targetFile.languageId}.`,
      isIncomplete: false,
      items: items.slice(0, 100),
    };
  }

  getHover(input: { targetFile: EditorVirtualFileInput }): HoverResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Semantic hover documentation is unavailable for "${input.targetFile.languageId}" (no language server attached).`,
      contents: null,
      range: null,
    };
  }

  getDefinition(input: { targetFile: EditorVirtualFileInput }): DefinitionResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Go-to-definition is unavailable for "${input.targetFile.languageId}" (no language server attached).`,
      locations: [],
    };
  }

  getReferences(input: { targetFile: EditorVirtualFileInput }): ReferencesResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Find-references is unavailable for "${input.targetFile.languageId}" (no language server attached).`,
      locations: [],
    };
  }

  getDocumentSymbols(input: { targetFile: EditorVirtualFileInput }) {
    const res = extractOutlineSymbols(input.targetFile.languageId, input.targetFile.content);
    return {
      supported: res.supported,
      capabilityStatus: res.supported ? ('SYNTAX_ONLY' as const) : ('UNSUPPORTED' as const),
      reason: res.supported
        ? `Syntactic declaration outline for ${input.targetFile.languageId}.`
        : `Symbol indexing is unavailable for "${input.targetFile.languageId}".`,
      symbols: res.symbols,
    };
  }

  getDiagnostics(input: { targetFile: EditorVirtualFileInput }): DiagnosticsResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Live language diagnostics are unavailable for "${input.targetFile.languageId}" in the editor backend; firmware builds use Phase 09 compiler pipelines.`,
      diagnostics: [],
      errorCount: 0,
      warningCount: 0,
    };
  }

  formatDocument(input: { targetFile: EditorVirtualFileInput }): FormattingResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Automated formatter unavailable for "${input.targetFile.languageId}" (clang-format/prettier/black process not installed).`,
      edits: [],
    };
  }

  getCodeActions(input: { targetFile: EditorVirtualFileInput }): CodeActionsResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: `Automated code actions are unavailable for "${input.targetFile.languageId}".`,
      actions: [],
    };
  }
}
