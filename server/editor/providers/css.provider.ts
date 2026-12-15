import type {
  CodeActionsResult,
  CompletionResult,
  DefinitionResult,
  DiagnosticsResult,
  DocumentSymbol,
  EditorDiagnostic,
  EditorLanguageId,
  EditorPosition,
  EditorVirtualFileInput,
  FormattingOptions,
  FormattingResult,
  HoverResult,
  LanguageConfigurationSpec,
  LanguageIntelligenceProvider,
  ReferencesResult,
} from '../types';
import {
  buildFullReplaceEdit,
  computeLineOffsets,
  offsetToPosition,
} from '../operations.service';
import { getLanguageConfiguration } from '../language.service';

const CSS_LANGUAGES: readonly EditorLanguageId[] = ['css'];

const COMMON_CSS_PROPERTIES: Record<string, string> = {
  display: 'Defines the element display type (block, flex, grid, inline-flex, none).',
  position: 'Specifies element positioning method (static, relative, absolute, fixed, sticky).',
  color: 'Sets foreground text color.',
  background: 'Shorthand for background color, image, repeat, and position.',
  'background-color': 'Sets background fill color.',
  margin: 'Sets outer margin spacing around an element.',
  padding: 'Sets inner padding spacing within an element.',
  width: 'Sets width of an element box.',
  height: 'Sets height of an element box.',
  'font-family': 'Specifies prioritized list of font family names.',
  'font-size': 'Sets font size.',
  'border-radius': 'Rounds outer border corners.',
  'flex-direction': 'Establishes main axis direction inside a flex container.',
  'justify-content': 'Aligns flex/grid items along the main axis.',
  'align-items': 'Aligns flex/grid items along the cross axis.',
  gap: 'Sets row and column gutters between flex/grid children.',
};

export class CssLanguageProvider implements LanguageIntelligenceProvider {
  readonly id = 'css-structural-provider';
  readonly supportedLanguages = CSS_LANGUAGES;

  supportsLanguage(languageId: EditorLanguageId): boolean {
    return languageId === 'css';
  }

  getCapabilities(languageId: EditorLanguageId): LanguageConfigurationSpec['capabilities'] {
    return getLanguageConfiguration(languageId).capabilities;
  }

  getCompletions(): CompletionResult {
    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      reason: 'Standard CSS property completions; full custom-property/PostCSS resolver is not bundled.',
      isIncomplete: false,
      items: Object.entries(COMMON_CSS_PROPERTIES).map(([prop, doc]) => ({
        label: prop,
        kind: 'property',
        detail: 'CSS property',
        documentation: doc,
        insertText: `${prop}: `,
      })),
    };
  }

  getHover(input: {
    targetFile: EditorVirtualFileInput;
    position: EditorPosition;
  }): HoverResult {
    const lines = input.targetFile.content.split(/\r?\n/);
    const lineText = lines[input.position.line - 1] ?? '';
    const match = /^\s*([a-zA-Z-]+)\s*:/.exec(lineText);
    if (!match) {
      return {
        supported: true,
        capabilityStatus: 'SYNTAX_ONLY',
        contents: null,
        range: null,
      };
    }
    const propName = match[1].toLowerCase();
    const doc = COMMON_CSS_PROPERTIES[propName];
    if (!doc) {
      return {
        supported: true,
        capabilityStatus: 'SYNTAX_ONLY',
        contents: null,
        range: null,
      };
    }
    const startCol = lineText.indexOf(match[1]) + 1;
    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      contents: `\`${propName}\` — ${doc}`,
      range: {
        start: { line: input.position.line, column: startCol },
        end: { line: input.position.line, column: startCol + propName.length },
      },
    };
  }

  getDefinition(): DefinitionResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: 'Go-to-definition is unsupported for standalone CSS files.',
      locations: [],
    };
  }

  getReferences(): ReferencesResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: 'Find-references is unsupported for standalone CSS files.',
      locations: [],
    };
  }

  getDocumentSymbols(input: { targetFile: EditorVirtualFileInput }) {
    const offsets = computeLineOffsets(input.targetFile.content);
    const symbols: DocumentSymbol[] = [];
    const ruleRegex = /(^|\n)\s*([^@{};\n][^;{}\n]*?)\s*\{/g;
    let m: RegExpExecArray | null;
    while ((m = ruleRegex.exec(input.targetFile.content)) !== null) {
      const selector = m[2].trim();
      if (!selector) continue;
      const startIdx = m.index + (m[1]?.length ?? 0);
      const startPos = offsetToPosition(offsets, startIdx);
      const endPos = offsetToPosition(offsets, startIdx + selector.length);
      symbols.push({
        name: selector,
        kind: 'selector',
        range: { start: startPos, end: endPos },
        selectionRange: { start: startPos, end: endPos },
      });
    }
    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY' as const,
      symbols,
    };
  }

  getDiagnostics(input: { targetFile: EditorVirtualFileInput }): DiagnosticsResult {
    const text = input.targetFile.content;
    const offsets = computeLineOffsets(text);
    const diagnostics: EditorDiagnostic[] = [];
    const braceStack: number[] = [];

    let inComment = false;
    let commentStart = -1;
    let quote: '"' | "'" | null = null;
    let quoteStart = -1;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const next = text[i + 1];

      if (inComment) {
        if (ch === '*' && next === '/') {
          inComment = false;
          i += 1;
        }
        continue;
      }

      if (quote) {
        if (ch === '\\') {
          i += 1;
          continue;
        }
        if (ch === '\n') {
          const pos = offsetToPosition(offsets, quoteStart);
          diagnostics.push({
            code: 'CSS_UNCLOSED_STRING',
            severity: 'error',
            message: 'Unterminated string literal in CSS.',
            source: 'css-structural-analyzer',
            fileId: input.targetFile.fileId,
            virtualPath: input.targetFile.virtualPath,
            range: { start: pos, end: { line: pos.line, column: pos.column + 1 } },
          });
          quote = null;
          continue;
        }
        if (ch === quote) {
          quote = null;
        }
        continue;
      }

      if (ch === '/' && next === '*') {
        inComment = true;
        commentStart = i;
        i += 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        quoteStart = i;
        continue;
      }
      if (ch === '{') {
        braceStack.push(i);
      } else if (ch === '}') {
        if (braceStack.length === 0) {
          const pos = offsetToPosition(offsets, i);
          diagnostics.push({
            code: 'CSS_UNEXPECTED_CLOSING_BRACE',
            severity: 'error',
            message: 'Unexpected closing brace "}" without matching opening block.',
            source: 'css-structural-analyzer',
            fileId: input.targetFile.fileId,
            virtualPath: input.targetFile.virtualPath,
            range: { start: pos, end: { line: pos.line, column: pos.column + 1 } },
          });
        } else {
          braceStack.pop();
        }
      }
    }

    if (inComment && commentStart >= 0) {
      const pos = offsetToPosition(offsets, commentStart);
      diagnostics.push({
        code: 'CSS_UNCLOSED_COMMENT',
        severity: 'error',
        message: 'Unclosed CSS block comment "/* ... */".',
        source: 'css-structural-analyzer',
        fileId: input.targetFile.fileId,
        virtualPath: input.targetFile.virtualPath,
        range: { start: pos, end: { line: pos.line, column: pos.column + 2 } },
      });
    }

    for (const openIdx of braceStack) {
      const pos = offsetToPosition(offsets, openIdx);
      diagnostics.push({
        code: 'CSS_UNCLOSED_BLOCK',
        severity: 'error',
        message: 'Unclosed CSS rule block "{".',
        source: 'css-structural-analyzer',
        fileId: input.targetFile.fileId,
        virtualPath: input.targetFile.virtualPath,
        range: { start: pos, end: { line: pos.line, column: pos.column + 1 } },
      });
    }

    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      diagnostics,
      errorCount: diagnostics.filter((d) => d.severity === 'error').length,
      warningCount: 0,
    };
  }

  formatDocument(input: {
    targetFile: EditorVirtualFileInput;
    options: FormattingOptions;
  }): FormattingResult {
    const indentUnit = input.options.insertSpaces
      ? ' '.repeat(Math.max(1, Math.min(8, input.options.tabSize)))
      : '\t';
    const rawLines = input.targetFile.content.split(/\r?\n/);
    const out: string[] = [];
    let depth = 0;

    for (const rawLine of rawLines) {
      const trimmed = rawLine.trim();
      if (!trimmed) {
        if (out.length > 0 && out[out.length - 1] !== '') {
          out.push('');
        }
        continue;
      }
      if (trimmed.startsWith('}')) {
        depth = Math.max(0, depth - 1);
      }
      out.push(`${indentUnit.repeat(depth)}${trimmed}`);
      if (trimmed.endsWith('{') && !trimmed.startsWith('/*')) {
        depth += 1;
      }
    }

    let formatted = out.join('\n').replace(/\n+$/g, '');
    if (input.options.insertFinalNewline !== false && formatted.length > 0) {
      formatted += '\n';
    }

    if (formatted === input.targetFile.content) {
      return {
        supported: true,
        capabilityStatus: 'SYNTAX_ONLY',
        edits: [],
        formattedContent: formatted,
      };
    }

    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      edits: [buildFullReplaceEdit(input.targetFile.content, formatted)],
      formattedContent: formatted,
    };
  }

  getCodeActions(): CodeActionsResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: 'Automated CSS quick-fixes are unavailable without a stylelint/CSS language server.',
      actions: [],
    };
  }
}
