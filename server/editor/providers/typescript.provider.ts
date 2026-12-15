import ts from 'typescript';
import type {
  CodeActionsResult,
  CompletionItem,
  CompletionItemKind,
  CompletionResult,
  DefinitionResult,
  DiagnosticSeverity,
  DiagnosticsResult,
  DocumentSymbol,
  EditorCodeAction,
  EditorDiagnostic,
  EditorLanguageId,
  EditorPosition,
  EditorRange,
  EditorVirtualFileInput,
  FormattingOptions,
  FormattingResult,
  HoverResult,
  LanguageConfigurationSpec,
  LanguageIntelligenceProvider,
  LocationMatch,
  ReferencesResult,
  SymbolKind,
  WorkspaceSymbolMatch,
} from '../types';
import {
  computeLineOffsets,
  offsetToPosition,
  positionToOffset,
} from '../operations.service';
import { getLanguageConfiguration } from '../language.service';

const TS_LANGUAGES: readonly EditorLanguageId[] = [
  'typescript',
  'tsx',
  'javascript',
  'jsx',
];

const VIRTUAL_ROOT = '/project';

const MINIMAL_LIB_DTS = `
declare var undefined: undefined;
declare var NaN: number;
declare var Infinity: number;
interface Object { toString(): string; valueOf(): Object; hasOwnProperty(v: PropertyKey): boolean; }
interface Function { apply(this: Function, thisArg: any, argArray?: any): any; call(this: Function, thisArg: any, ...argArray: any[]): any; bind(this: Function, thisArg: any, ...argArray: any[]): any; readonly length: number; }
interface CallableFunction extends Function {}
interface NewableFunction extends Function {}
interface IArguments { [index: number]: any; length: number; }
interface String { readonly length: number; charAt(pos: number): string; indexOf(searchString: string, position?: number): number; slice(start?: number, end?: number): string; split(separator: string | RegExp, limit?: number): string[]; trim(): string; toLowerCase(): string; toUpperCase(): string; includes(searchString: string, position?: number): boolean; startsWith(searchString: string, position?: number): boolean; endsWith(searchString: string, position?: number): boolean; replace(searchValue: string | RegExp, replaceValue: string): string; }
interface Number { toFixed(fractionDigits?: number): string; toString(radix?: number): string; }
interface Boolean {}
interface RegExp { test(string: string): boolean; exec(string: string): RegExpExecArray | null; }
interface RegExpExecArray extends Array<string> { index: number; input: string; }
interface Array<T> { length: number; push(...items: T[]): number; pop(): T | undefined; concat(...items: T[]): T[]; join(separator?: string): string; slice(start?: number, end?: number): T[]; indexOf(searchElement: T, fromIndex?: number): number; forEach(callbackfn: (value: T, index: number, array: T[]) => void): void; map<U>(callbackfn: (value: T, index: number, array: T[]) => U): U[]; filter(predicate: (value: T, index: number, array: T[]) => unknown): T[]; find(predicate: (value: T, index: number, array: T[]) => unknown): T | undefined; some(predicate: (value: T, index: number, array: T[]) => unknown): boolean; every(predicate: (value: T, index: number, array: T[]) => unknown): boolean; reduce<U>(callbackfn: (previousValue: U, currentValue: T, currentIndex: number, array: T[]) => U, initialValue: U): U; includes(searchElement: T): boolean; [n: number]: T; }
interface ReadonlyArray<T> { readonly length: number; [n: number]: T; }
interface Promise<T> { then<TResult1 = T, TResult2 = never>(onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null, onrejected?: ((reason: any) => TResult2 | PromiseLike<TResult2>) | null): Promise<TResult1 | TResult2>; catch<TResult = never>(onrejected?: ((reason: any) => TResult | PromiseLike<TResult>) | null): Promise<T | TResult>; }
interface PromiseLike<T> { then<TResult1 = T>(onfulfilled?: ((value: T) => TResult1 | PromiseLike<TResult1>) | null): PromiseLike<TResult1>; }
interface PromiseConstructor { resolve<T>(value: T | PromiseLike<T>): Promise<T>; reject<T = never>(reason?: any): Promise<T>; all<T>(values: ReadonlyArray<T | PromiseLike<T>>): Promise<T[]>; }
declare var Promise: PromiseConstructor;
declare var console: { log(...data: any[]): void; error(...data: any[]): void; warn(...data: any[]): void; info(...data: any[]): void; };
declare var Math: { max(...values: number[]): number; min(...values: number[]): number; floor(x: number): number; ceil(x: number): number; round(x: number): number; abs(x: number): number; random(): number; PI: number; };
declare var JSON: { parse(text: string): any; stringify(value: any, replacer?: any, space?: string | number): string; };
interface Record<K extends keyof any, T> {}
type Partial<T> = { [P in keyof T]?: T[P]; };
type Required<T> = { [P in keyof T]-?: T[P]; };
type Readonly<T> = { readonly [P in keyof T]: T[P]; };
type Pick<T, K extends keyof T> = { [P in K]: T[P]; };
type Omit<T, K extends keyof any> = Pick<T, Exclude<keyof T, K>>;
type Exclude<T, U> = T extends U ? never : T;
type Extract<T, U> = T extends U ? T : never;
type NonNullable<T> = T & {};
type PropertyKey = string | number | symbol;
declare function parseInt(string: string, radix?: number): number;
declare function parseFloat(string: string): number;
declare function isNaN(number: number): boolean;
declare function isFinite(number: number): boolean;
declare function setTimeout(handler: (...args: any[]) => void, timeout?: number): number;
declare function clearTimeout(id?: number): void;
`;

function toVirtualTsFileName(virtualPath: string): string {
  const clean = virtualPath.replace(/^\/+/, '');
  return `${VIRTUAL_ROOT}/${clean}`;
}

function fromVirtualTsFileName(tsPath: string): string {
  if (tsPath.startsWith(`${VIRTUAL_ROOT}/`)) {
    return tsPath.slice(VIRTUAL_ROOT.length + 1);
  }
  return tsPath.replace(/^\/+/, '');
}

function createTsLanguageServiceWorkspace(allFiles: EditorVirtualFileInput[]): {
  service: ts.LanguageService;
  fileMapByTsPath: Map<string, EditorVirtualFileInput>;
  offsetsByTsPath: Map<string, number[]>;
} {
  const fileMapByTsPath = new Map<string, EditorVirtualFileInput>();
  const contentByTsPath = new Map<string, string>();
  const offsetsByTsPath = new Map<string, number[]>();

  for (const file of allFiles) {
    if (!TS_LANGUAGES.includes(file.languageId) && file.languageId !== 'json') {
      continue;
    }
    const tsPath = toVirtualTsFileName(file.virtualPath);
    fileMapByTsPath.set(tsPath, file);
    contentByTsPath.set(tsPath, file.content);
    offsetsByTsPath.set(tsPath, computeLineOffsets(file.content));
  }

  const libFileName = '/__lib.d.ts';
  contentByTsPath.set(libFileName, MINIMAL_LIB_DTS);

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    checkJs: false,
    jsx: ts.JsxEmit.Preserve,
    strict: true,
    noEmit: true,
    resolveJsonModule: true,
    esModuleInterop: true,
    skipLibCheck: true,
    baseUrl: VIRTUAL_ROOT,
  };

  const host: ts.LanguageServiceHost = {
    getScriptFileNames: () => [
      libFileName,
      ...Array.from(fileMapByTsPath.keys()).filter((p) => !p.endsWith('.json')),
    ],
    getScriptVersion: () => '1',
    getScriptSnapshot: (fileName) => {
      const content = contentByTsPath.get(fileName);
      return content !== undefined ? ts.ScriptSnapshot.fromString(content) : undefined;
    },
    getCurrentDirectory: () => VIRTUAL_ROOT,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: () => libFileName,
    fileExists: (fileName) => contentByTsPath.has(fileName),
    readFile: (fileName) => contentByTsPath.get(fileName),
    readDirectory: () => [],
    directoryExists: (dirName) => dirName === VIRTUAL_ROOT || dirName === '/' || dirName.startsWith(`${VIRTUAL_ROOT}/`),
    getDirectories: () => [],
  };

  const service = ts.createLanguageService(host, ts.createDocumentRegistry());
  return { service, fileMapByTsPath, offsetsByTsPath };
}

function mapTsCompletionKind(kind: ts.ScriptElementKind): CompletionItemKind {
  switch (kind) {
    case ts.ScriptElementKind.keyword:
      return 'keyword';
    case ts.ScriptElementKind.functionElement:
    case ts.ScriptElementKind.localFunctionElement:
      return 'function';
    case ts.ScriptElementKind.memberFunctionElement:
      return 'method';
    case ts.ScriptElementKind.memberVariableElement:
    case ts.ScriptElementKind.memberGetAccessorElement:
    case ts.ScriptElementKind.memberSetAccessorElement:
      return 'property';
    case ts.ScriptElementKind.classElement:
    case ts.ScriptElementKind.localClassElement:
      return 'class';
    case ts.ScriptElementKind.interfaceElement:
      return 'interface';
    case ts.ScriptElementKind.typeElement:
    case ts.ScriptElementKind.typeParameterElement:
      return 'type';
    case ts.ScriptElementKind.moduleElement:
    case ts.ScriptElementKind.externalModuleName:
      return 'module';
    case ts.ScriptElementKind.constElement:
    case ts.ScriptElementKind.enumMemberElement:
      return 'constant';
    case ts.ScriptElementKind.variableElement:
    case ts.ScriptElementKind.localVariableElement:
    case ts.ScriptElementKind.letElement:
    case ts.ScriptElementKind.parameterElement:
      return 'variable';
    default:
      return 'text';
  }
}

function mapTsSymbolKind(kind: ts.ScriptElementKind): SymbolKind {
  switch (kind) {
    case ts.ScriptElementKind.moduleElement:
      return 'module';
    case ts.ScriptElementKind.classElement:
    case ts.ScriptElementKind.localClassElement:
      return 'class';
    case ts.ScriptElementKind.interfaceElement:
      return 'interface';
    case ts.ScriptElementKind.enumElement:
      return 'enum';
    case ts.ScriptElementKind.functionElement:
    case ts.ScriptElementKind.localFunctionElement:
      return 'function';
    case ts.ScriptElementKind.memberFunctionElement:
    case ts.ScriptElementKind.constructSignatureElement:
      return 'method';
    case ts.ScriptElementKind.memberVariableElement:
    case ts.ScriptElementKind.memberGetAccessorElement:
    case ts.ScriptElementKind.memberSetAccessorElement:
      return 'property';
    case ts.ScriptElementKind.constElement:
      return 'constant';
    default:
      return 'variable';
  }
}

function spanToRange(
  offsets: number[],
  start: number,
  length: number
): EditorRange {
  return {
    start: offsetToPosition(offsets, start),
    end: offsetToPosition(offsets, start + length),
  };
}

function mapNavTreeToDocumentSymbol(
  item: ts.NavigationTree,
  offsets: number[]
): DocumentSymbol | null {
  if (!item.spans || item.spans.length === 0) return null;
  const fullSpan = item.spans[0];
  const nameSpan = item.nameSpan ?? fullSpan;

  const children: DocumentSymbol[] = [];
  if (item.childItems) {
    for (const child of item.childItems) {
      const mapped = mapNavTreeToDocumentSymbol(child, offsets);
      if (mapped) children.push(mapped);
    }
  }

  return {
    name: item.text || '<anonymous>',
    detail: item.kindModifiers || undefined,
    kind: mapTsSymbolKind(item.kind),
    range: spanToRange(offsets, fullSpan.start, fullSpan.length),
    selectionRange: spanToRange(offsets, nameSpan.start, nameSpan.length),
    ...(children.length > 0 ? { children } : {}),
  };
}

function mapDiagnosticSeverity(cat: ts.DiagnosticCategory): DiagnosticSeverity {
  switch (cat) {
    case ts.DiagnosticCategory.Error:
      return 'error';
    case ts.DiagnosticCategory.Warning:
      return 'warning';
    case ts.DiagnosticCategory.Suggestion:
      return 'hint';
    case ts.DiagnosticCategory.Message:
    default:
      return 'info';
  }
}

export class TypeScriptLanguageProvider implements LanguageIntelligenceProvider {
  readonly id = 'typescript-language-service';
  readonly supportedLanguages = TS_LANGUAGES;

  supportsLanguage(languageId: EditorLanguageId): boolean {
    return TS_LANGUAGES.includes(languageId);
  }

  getCapabilities(languageId: EditorLanguageId): LanguageConfigurationSpec['capabilities'] {
    return getLanguageConfiguration(languageId).capabilities;
  }

  getCompletions(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
    triggerCharacter?: string;
  }): CompletionResult {
    const { service, offsetsByTsPath } = createTsLanguageServiceWorkspace(input.allFiles);
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);
    const offset = positionToOffset(input.targetFile.content, offsets, input.position);

    const completions = service.getCompletionsAtPosition(tsPath, offset, {
      triggerCharacter: input.triggerCharacter as ts.CompletionsTriggerCharacter | undefined,
      includeCompletionsWithInsertText: true,
    });

    if (!completions) {
      return {
        supported: true,
        capabilityStatus: 'FULL',
        isIncomplete: false,
        items: [],
      };
    }

    const items: CompletionItem[] = completions.entries
      .slice(0, 100)
      .map((entry) => {
        let detail: string | undefined;
        let documentation: string | undefined;
        if (entry.source || entry.kind !== ts.ScriptElementKind.keyword) {
          const details = service.getCompletionEntryDetails(
            tsPath,
            offset,
            entry.name,
            undefined,
            entry.source,
            undefined,
            entry.data
          );
          if (details) {
            detail = ts.displayPartsToString(details.displayParts) || undefined;
            documentation = details.documentation
              ? ts.displayPartsToString(details.documentation) || undefined
              : undefined;
          }
        }
        return {
          label: entry.name,
          kind: mapTsCompletionKind(entry.kind),
          ...(detail ? { detail } : {}),
          ...(documentation ? { documentation } : {}),
          insertText: entry.insertText ?? entry.name,
          sortText: entry.sortText,
          filterText: entry.filterText,
        };
      });

    return {
      supported: true,
      capabilityStatus: 'FULL',
      isIncomplete: Boolean(completions.isIncomplete),
      items,
    };
  }

  getHover(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
  }): HoverResult {
    const { service, offsetsByTsPath } = createTsLanguageServiceWorkspace(input.allFiles);
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);
    const offset = positionToOffset(input.targetFile.content, offsets, input.position);

    const quickInfo = service.getQuickInfoAtPosition(tsPath, offset);
    if (!quickInfo) {
      return {
        supported: true,
        capabilityStatus: 'FULL',
        contents: null,
        range: null,
      };
    }

    const signature = ts.displayPartsToString(quickInfo.displayParts);
    const docs = quickInfo.documentation
      ? ts.displayPartsToString(quickInfo.documentation)
      : '';
    const contents = docs ? `${signature}\n\n${docs}` : signature;

    return {
      supported: true,
      capabilityStatus: 'FULL',
      contents: contents || null,
      range: spanToRange(offsets, quickInfo.textSpan.start, quickInfo.textSpan.length),
    };
  }

  getDefinition(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
  }): DefinitionResult {
    const { service, fileMapByTsPath, offsetsByTsPath } = createTsLanguageServiceWorkspace(
      input.allFiles
    );
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);
    const offset = positionToOffset(input.targetFile.content, offsets, input.position);

    const defs = service.getDefinitionAtPosition(tsPath, offset) ?? [];
    const locations: LocationMatch[] = [];

    for (const def of defs) {
      const targetFile = fileMapByTsPath.get(def.fileName);
      if (!targetFile) continue;
      const targetOffsets =
        offsetsByTsPath.get(def.fileName) ?? computeLineOffsets(targetFile.content);
      locations.push({
        fileId: targetFile.fileId,
        virtualPath: targetFile.virtualPath,
        range: spanToRange(targetOffsets, def.textSpan.start, def.textSpan.length),
        previewText: targetFile.content.slice(
          def.textSpan.start,
          def.textSpan.start + def.textSpan.length
        ),
        isDefinition: true,
      });
    }

    return {
      supported: true,
      capabilityStatus: 'FULL',
      locations,
    };
  }

  getReferences(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    position: EditorPosition;
    includeDeclaration?: boolean;
  }): ReferencesResult {
    const { service, fileMapByTsPath, offsetsByTsPath } = createTsLanguageServiceWorkspace(
      input.allFiles
    );
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);
    const offset = positionToOffset(input.targetFile.content, offsets, input.position);

    const refs = service.getReferencesAtPosition(tsPath, offset) ?? [];
    const defs = service.getDefinitionAtPosition(tsPath, offset) ?? [];
    const defKeySet = new Set(
      defs.map((d) => `${d.fileName}:${d.textSpan.start}:${d.textSpan.length}`)
    );

    const locations: LocationMatch[] = [];
    for (const ref of refs) {
      const refKey = `${ref.fileName}:${ref.textSpan.start}:${ref.textSpan.length}`;
      const isDef = defKeySet.has(refKey);
      if (input.includeDeclaration === false && isDef) {
        continue;
      }
      const targetFile = fileMapByTsPath.get(ref.fileName);
      if (!targetFile) continue;
      const targetOffsets =
        offsetsByTsPath.get(ref.fileName) ?? computeLineOffsets(targetFile.content);
      locations.push({
        fileId: targetFile.fileId,
        virtualPath: targetFile.virtualPath,
        range: spanToRange(targetOffsets, ref.textSpan.start, ref.textSpan.length),
        previewText: targetFile.content.slice(
          ref.textSpan.start,
          ref.textSpan.start + ref.textSpan.length
        ),
        isDefinition: isDef,
      });
    }

    return {
      supported: true,
      capabilityStatus: 'FULL',
      locations,
    };
  }

  getDocumentSymbols(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
  }) {
    const { service, offsetsByTsPath } = createTsLanguageServiceWorkspace(input.allFiles);
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);

    const tree = service.getNavigationTree(tsPath);
    const symbols: DocumentSymbol[] = [];
    if (tree.childItems) {
      for (const child of tree.childItems) {
        const mapped = mapNavTreeToDocumentSymbol(child, offsets);
        if (mapped) symbols.push(mapped);
      }
    }

    return {
      supported: true,
      capabilityStatus: 'FULL' as const,
      symbols,
    };
  }

  getWorkspaceSymbols(input: {
    allFiles: EditorVirtualFileInput[];
    query: string;
  }): WorkspaceSymbolMatch[] {
    const { service, fileMapByTsPath, offsetsByTsPath } = createTsLanguageServiceWorkspace(
      input.allFiles
    );
    const needle = input.query.trim();
    if (!needle) {
      // Collect top-level document symbols across project files when query is empty
      const out: WorkspaceSymbolMatch[] = [];
      for (const [tsPath, vfile] of fileMapByTsPath.entries()) {
        if (vfile.languageId === 'json') continue;
        const tree = service.getNavigationTree(tsPath);
        const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(vfile.content);
        for (const child of tree.childItems ?? []) {
          const span = child.nameSpan ?? child.spans?.[0];
          if (!span || !child.text || child.text === '<global>') continue;
          out.push({
            name: child.text,
            kind: mapTsSymbolKind(child.kind),
            fileId: vfile.fileId,
            virtualPath: vfile.virtualPath,
            range: spanToRange(offsets, span.start, span.length),
          });
        }
      }
      return out.slice(0, 150);
    }

    const navItems = service.getNavigateToItems(needle, 150);
    const matches: WorkspaceSymbolMatch[] = [];
    for (const item of navItems) {
      const targetFile = fileMapByTsPath.get(item.fileName);
      if (!targetFile) continue;
      const offsets =
        offsetsByTsPath.get(item.fileName) ?? computeLineOffsets(targetFile.content);
      matches.push({
        name: item.name,
        kind: mapTsSymbolKind(item.kind),
        containerName: item.containerName || undefined,
        fileId: targetFile.fileId,
        virtualPath: targetFile.virtualPath,
        range: spanToRange(offsets, item.textSpan.start, item.textSpan.length),
      });
    }
    return matches;
  }

  getDiagnostics(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
  }): DiagnosticsResult {
    const { service, offsetsByTsPath } = createTsLanguageServiceWorkspace(input.allFiles);
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);

    const rawDiagnostics = [
      ...service.getSyntacticDiagnostics(tsPath),
      ...service.getSemanticDiagnostics(tsPath),
      ...service.getSuggestionDiagnostics(tsPath),
    ];

    const diagnostics: EditorDiagnostic[] = rawDiagnostics.map((d) => {
      const start = d.start ?? 0;
      const length = d.length ?? 0;
      return {
        code: `TS${d.code}`,
        severity: mapDiagnosticSeverity(d.category),
        message: ts.flattenDiagnosticMessageText(d.messageText, '\n'),
        source: 'typescript',
        fileId: input.targetFile.fileId,
        virtualPath: input.targetFile.virtualPath,
        range: spanToRange(offsets, start, length),
      };
    });

    return {
      supported: true,
      capabilityStatus: 'FULL',
      diagnostics,
      errorCount: diagnostics.filter((d) => d.severity === 'error').length,
      warningCount: diagnostics.filter((d) => d.severity === 'warning').length,
    };
  }

  formatDocument(input: {
    targetFile: EditorVirtualFileInput;
    range?: EditorRange;
    options: FormattingOptions;
  }): FormattingResult {
    const { service, offsetsByTsPath } = createTsLanguageServiceWorkspace([input.targetFile]);
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);

    const formatSettings: ts.FormatCodeSettings = {
      indentSize: input.options.tabSize,
      tabSize: input.options.tabSize,
      convertTabsToSpaces: input.options.insertSpaces,
      newLineCharacter: input.targetFile.content.includes('\r\n') ? '\r\n' : '\n',
      insertSpaceAfterCommaDelimiter: true,
      insertSpaceAfterSemicolonInForStatements: true,
      insertSpaceBeforeAndAfterBinaryOperators: true,
      insertSpaceAfterKeywordsInControlFlowStatements: true,
      insertSpaceAfterOpeningAndBeforeClosingNonemptyBraces: true,
      trimTrailingWhitespace: input.options.trimTrailingWhitespace ?? true,
    };

    const tsChanges = input.range
      ? service.getFormattingEditsForRange(
          tsPath,
          positionToOffset(input.targetFile.content, offsets, input.range.start),
          positionToOffset(input.targetFile.content, offsets, input.range.end),
          formatSettings
        )
      : service.getFormattingEditsForDocument(tsPath, formatSettings);

    const edits = tsChanges.map((change) => ({
      range: spanToRange(offsets, change.span.start, change.span.length),
      text: change.newText,
    }));

    // Compute preview formatted string in reverse offset order
    let formattedContent = input.targetFile.content;
    const sortedDesc = [...tsChanges].sort((a, b) => b.span.start - a.span.start);
    for (const c of sortedDesc) {
      formattedContent =
        formattedContent.slice(0, c.span.start) +
        c.newText +
        formattedContent.slice(c.span.start + c.span.length);
    }

    if (input.options.insertFinalNewline && formattedContent.length > 0 && !formattedContent.endsWith('\n')) {
      const endPos = offsetToPosition(offsets, input.targetFile.content.length);
      edits.push({
        range: { start: endPos, end: endPos },
        text: '\n',
      });
      formattedContent += '\n';
    }

    return {
      supported: true,
      capabilityStatus: 'FULL',
      edits,
      formattedContent,
    };
  }

  getCodeActions(input: {
    targetFile: EditorVirtualFileInput;
    allFiles: EditorVirtualFileInput[];
    range: EditorRange;
  }): CodeActionsResult {
    const { service, fileMapByTsPath, offsetsByTsPath } = createTsLanguageServiceWorkspace(
      input.allFiles
    );
    const tsPath = toVirtualTsFileName(input.targetFile.virtualPath);
    const offsets = offsetsByTsPath.get(tsPath) ?? computeLineOffsets(input.targetFile.content);
    const startOffset = positionToOffset(input.targetFile.content, offsets, input.range.start);
    const endOffset = positionToOffset(input.targetFile.content, offsets, input.range.end);

    const semantic = service.getSemanticDiagnostics(tsPath);
    const errorCodes = Array.from(
      new Set(
        semantic
          .filter((d) => {
            const ds = d.start ?? 0;
            const de = ds + (d.length ?? 0);
            return de >= startOffset && ds <= endOffset;
          })
          .map((d) => d.code)
      )
    );

    const formatSettings: ts.FormatCodeSettings = {
      indentSize: 2,
      tabSize: 2,
      convertTabsToSpaces: true,
      newLineCharacter: '\n',
    };

    const actions: EditorCodeAction[] = [];

    if (errorCodes.length > 0) {
      const fixes = service.getCodeFixesAtPosition(
        tsPath,
        startOffset,
        endOffset,
        errorCodes,
        formatSettings,
        {}
      );
      for (const fix of fixes) {
        actions.push({
          actionId: `tsfix:${fix.fixName}:${startOffset}`,
          title: fix.description,
          kind: 'quickfix',
          diagnosticCode: errorCodes.map((c) => `TS${c}`).join(','),
          edits: fix.changes
            .map((fc) => {
              const fileEntry = fileMapByTsPath.get(fc.fileName);
              const fOffsets =
                offsetsByTsPath.get(fc.fileName) ??
                computeLineOffsets(fileEntry?.content ?? input.targetFile.content);
              return {
                fileId: fileEntry?.fileId ?? input.targetFile.fileId,
                virtualPath:
                  fileEntry?.virtualPath ?? fromVirtualTsFileName(fc.fileName),
                changes: fc.textChanges.map((tc) => ({
                  range: spanToRange(fOffsets, tc.span.start, tc.span.length),
                  text: tc.newText,
                })),
              };
            })
            .filter((e) => e.changes.length > 0),
        });
      }
    }

    // Organize Imports real action via TypeScript LS
    const organizeChanges = service.organizeImports(
      { type: 'file', fileName: tsPath },
      formatSettings,
      {}
    );
    const mappedOrganize = organizeChanges
      .map((fc) => ({
        fileId: input.targetFile.fileId,
        virtualPath: input.targetFile.virtualPath,
        changes: fc.textChanges.map((tc) => ({
          range: spanToRange(offsets, tc.span.start, tc.span.length),
          text: tc.newText,
        })),
      }))
      .filter((e) => e.changes.length > 0);

    if (mappedOrganize.length > 0) {
      actions.push({
        actionId: 'ts:organize-imports',
        title: 'Organize Imports',
        kind: 'source.organizeImports',
        edits: mappedOrganize,
      });
    }

    return {
      supported: true,
      capabilityStatus: 'FULL',
      actions,
    };
  }
}
