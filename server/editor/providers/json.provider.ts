import ts from 'typescript';
import type {
  CodeActionsResult,
  CompletionResult,
  DefinitionResult,
  DiagnosticsResult,
  DocumentSymbol,
  EditorLanguageId,
  EditorPosition,
  EditorRange,
  EditorVirtualFileInput,
  FormattingOptions,
  FormattingResult,
  HoverResult,
  LanguageConfigurationSpec,
  LanguageIntelligenceProvider,
  ReferencesResult,
  SymbolKind,
} from '../types';
import {
  buildFullReplaceEdit,
  computeLineOffsets,
  offsetToPosition,
  positionToOffset,
} from '../operations.service';
import { getLanguageConfiguration } from '../language.service';

const JSON_LANGUAGES: readonly EditorLanguageId[] = ['json'];

function parseJsonSyntaxPosition(errorMessage: string, content: string): EditorRange {
  const posMatch = /position\s+(\d+)/i.exec(errorMessage);
  const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(errorMessage);
  const offsets = computeLineOffsets(content);

  if (lineColMatch) {
    const line = Math.max(1, Number.parseInt(lineColMatch[1], 10));
    const col = Math.max(1, Number.parseInt(lineColMatch[2], 10));
    return {
      start: { line, column: col },
      end: { line, column: col + 1 },
    };
  }
  if (posMatch) {
    const idx = Math.min(content.length, Math.max(0, Number.parseInt(posMatch[1], 10)));
    const start = offsetToPosition(offsets, idx);
    const end = offsetToPosition(offsets, Math.min(content.length, idx + 1));
    return { start, end };
  }

  return {
    start: { line: 1, column: 1 },
    end: { line: 1, column: 2 },
  };
}

function collectJsonSymbolsFromAst(
  node: ts.Node,
  sourceFile: ts.JsonSourceFile,
  offsets: number[]
): DocumentSymbol[] {
  const symbols: DocumentSymbol[] = [];

  if (ts.isObjectLiteralExpression(node)) {
    for (const prop of node.properties) {
      if (ts.isPropertyAssignment(prop)) {
        const keyText = ts.isStringLiteral(prop.name)
          ? prop.name.text
          : prop.name.getText(sourceFile);
        const fullStart = prop.getStart(sourceFile);
        const fullEnd = prop.getEnd();
        const nameStart = prop.name.getStart(sourceFile);
        const nameEnd = prop.name.getEnd();

        let kind: SymbolKind = 'key';
        let detail: string = 'value';
        if (ts.isObjectLiteralExpression(prop.initializer)) {
          kind = 'module';
          detail = 'object';
        } else if (ts.isArrayLiteralExpression(prop.initializer)) {
          kind = 'property';
          detail = `array[${prop.initializer.elements.length}]`;
        } else if (ts.isStringLiteral(prop.initializer)) {
          detail = 'string';
        } else if (ts.isNumericLiteral(prop.initializer)) {
          detail = 'number';
        } else if (
          prop.initializer.kind === ts.SyntaxKind.TrueKeyword ||
          prop.initializer.kind === ts.SyntaxKind.FalseKeyword
        ) {
          detail = 'boolean';
        } else if (prop.initializer.kind === ts.SyntaxKind.NullKeyword) {
          detail = 'null';
        }

        const children = collectJsonSymbolsFromAst(prop.initializer, sourceFile, offsets);
        symbols.push({
          name: keyText,
          detail,
          kind,
          range: {
            start: offsetToPosition(offsets, fullStart),
            end: offsetToPosition(offsets, fullEnd),
          },
          selectionRange: {
            start: offsetToPosition(offsets, nameStart),
            end: offsetToPosition(offsets, nameEnd),
          },
          ...(children.length > 0 ? { children } : {}),
        });
      }
    }
  } else if (ts.isArrayLiteralExpression(node)) {
    node.elements.forEach((el, index) => {
      const children = collectJsonSymbolsFromAst(el, sourceFile, offsets);
      if (children.length > 0) {
        symbols.push({
          name: `[${index}]`,
          kind: 'key',
          range: {
            start: offsetToPosition(offsets, el.getStart(sourceFile)),
            end: offsetToPosition(offsets, el.getEnd()),
          },
          selectionRange: {
            start: offsetToPosition(offsets, el.getStart(sourceFile)),
            end: offsetToPosition(offsets, el.getStart(sourceFile) + 1),
          },
          children,
        });
      }
    });
  }

  return symbols;
}

export class JsonLanguageProvider implements LanguageIntelligenceProvider {
  readonly id = 'json-structural-provider';
  readonly supportedLanguages = JSON_LANGUAGES;

  supportsLanguage(languageId: EditorLanguageId): boolean {
    return languageId === 'json';
  }

  getCapabilities(languageId: EditorLanguageId): LanguageConfigurationSpec['capabilities'] {
    return getLanguageConfiguration(languageId).capabilities;
  }

  getCompletions(input: {
    targetFile: EditorVirtualFileInput;
    position: EditorPosition;
  }): CompletionResult {
    const baseName = input.targetFile.virtualPath.split('/').pop()?.toLowerCase() ?? '';
    const items =
      baseName === 'package.json'
        ? [
            { label: 'name', kind: 'property' as const, insertText: '"name": ""' },
            { label: 'version', kind: 'property' as const, insertText: '"version": "0.1.0"' },
            { label: 'scripts', kind: 'property' as const, insertText: '"scripts": {}' },
            { label: 'dependencies', kind: 'property' as const, insertText: '"dependencies": {}' },
          ]
        : [
            { label: 'true', kind: 'keyword' as const, insertText: 'true' },
            { label: 'false', kind: 'keyword' as const, insertText: 'false' },
            { label: 'null', kind: 'keyword' as const, insertText: 'null' },
          ];

    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      reason: 'JSON literal/manifest suggestions only; arbitrary JSON Schema LSP is not loaded.',
      isIncomplete: false,
      items,
    };
  }

  getHover(input: {
    targetFile: EditorVirtualFileInput;
    position: EditorPosition;
  }): HoverResult {
    const sf = ts.parseJsonText(input.targetFile.virtualPath, input.targetFile.content);
    const offsets = computeLineOffsets(input.targetFile.content);
    const offset = positionToOffset(input.targetFile.content, offsets, input.position);

    const pathSegments: string[] = [];
    let matchedRange: EditorRange | null = null;
    let valueType: string | null = null;

    function walk(node: ts.Node) {
      if (offset < node.getStart(sf) || offset > node.getEnd()) return;
      if (ts.isPropertyAssignment(node)) {
        const keyText = ts.isStringLiteral(node.name)
          ? node.name.text
          : node.name.getText(sf);
        pathSegments.push(keyText);
        matchedRange = {
          start: offsetToPosition(offsets, node.name.getStart(sf)),
          end: offsetToPosition(offsets, node.name.getEnd()),
        };
        valueType = ts.SyntaxKind[node.initializer.kind] ?? 'value';
      }
      ts.forEachChild(node, walk);
    }

    if (sf.statements.length > 0) {
      walk(sf.statements[0].expression);
    }

    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      contents:
        pathSegments.length > 0
          ? `JSON Path: \`$.${pathSegments.join('.')}\`${valueType ? ` (${valueType})` : ''}`
          : null,
      range: matchedRange,
    };
  }

  getDefinition(): DefinitionResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: 'Go-to-definition is unsupported for JSON documents.',
      locations: [],
    };
  }

  getReferences(): ReferencesResult {
    return {
      supported: false,
      capabilityStatus: 'UNSUPPORTED',
      reason: 'Find-references is unsupported for JSON documents.',
      locations: [],
    };
  }

  getDocumentSymbols(input: { targetFile: EditorVirtualFileInput }) {
    const sf = ts.parseJsonText(input.targetFile.virtualPath, input.targetFile.content);
    const offsets = computeLineOffsets(input.targetFile.content);
    const symbols =
      sf.statements.length > 0
        ? collectJsonSymbolsFromAst(sf.statements[0].expression, sf, offsets)
        : [];
    return {
      supported: true,
      capabilityStatus: 'FULL' as const,
      symbols,
    };
  }

  getDiagnostics(input: { targetFile: EditorVirtualFileInput }): DiagnosticsResult {
    const diagnostics = [];
    try {
      JSON.parse(input.targetFile.content);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Invalid JSON syntax.';
      diagnostics.push({
        code: 'JSON_SYNTAX_ERROR',
        severity: 'error' as const,
        message,
        source: 'json-parser',
        fileId: input.targetFile.fileId,
        virtualPath: input.targetFile.virtualPath,
        range: parseJsonSyntaxPosition(message, input.targetFile.content),
      });
    }
    return {
      supported: true,
      capabilityStatus: 'FULL',
      diagnostics,
      errorCount: diagnostics.length,
      warningCount: 0,
    };
  }

  formatDocument(input: {
    targetFile: EditorVirtualFileInput;
    options: FormattingOptions;
  }): FormattingResult {
    try {
      const parsed = JSON.parse(input.targetFile.content);
      const indent = input.options.insertSpaces
        ? Math.max(1, Math.min(8, input.options.tabSize))
        : '\t';
      let formatted = JSON.stringify(parsed, null, indent);
      if (input.options.insertFinalNewline !== false && !formatted.endsWith('\n')) {
        formatted += '\n';
      }
      if (formatted === input.targetFile.content) {
        return {
          supported: true,
          capabilityStatus: 'FULL',
          edits: [],
          formattedContent: formatted,
        };
      }
      return {
        supported: true,
        capabilityStatus: 'FULL',
        edits: [buildFullReplaceEdit(input.targetFile.content, formatted)],
        formattedContent: formatted,
      };
    } catch (err) {
      return {
        supported: false,
        capabilityStatus: 'SYNTAX_ONLY',
        reason: `Cannot format invalid JSON: ${err instanceof Error ? err.message : 'syntax error'}`,
        edits: [],
      };
    }
  }

  getCodeActions(input: { targetFile: EditorVirtualFileInput }): CodeActionsResult {
    // Offer canonical format action when valid JSON differs from pretty-printed output
    const fmt = this.formatDocument({
      targetFile: input.targetFile,
      options: { tabSize: 2, insertSpaces: true, insertFinalNewline: true },
    });
    if (!fmt.supported || fmt.edits.length === 0) {
      return {
        supported: true,
        capabilityStatus: 'SYNTAX_ONLY',
        actions: [],
      };
    }
    return {
      supported: true,
      capabilityStatus: 'SYNTAX_ONLY',
      actions: [
        {
          actionId: 'json:format-document',
          title: 'Format JSON Document',
          kind: 'refactor',
          edits: [
            {
              fileId: input.targetFile.fileId,
              virtualPath: input.targetFile.virtualPath,
              changes: fmt.edits,
            },
          ],
        },
      ],
    };
  }
}
