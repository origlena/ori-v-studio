import type {
  EditorLanguageId,
  LanguageConfigurationSpec,
} from './types';

const COMMON_CODE_PAIRS: readonly (readonly [string, string])[] = [
  ['{', '}'],
  ['[', ']'],
  ['(', ')'],
  ['"', '"'],
  ["'", "'"],
];

const LANGUAGE_CONFIGS: Record<EditorLanguageId, LanguageConfigurationSpec> = {
  typescript: {
    languageId: 'typescript',
    displayName: 'TypeScript',
    extensions: ['.ts', '.mts', '.cts'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: [...COMMON_CODE_PAIRS, ['`', '`']],
    surroundingPairs: [...COMMON_CODE_PAIRS, ['`', '`']],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'FULL',
      hover: 'FULL',
      definition: 'FULL',
      references: 'FULL',
      symbols: 'FULL',
      diagnostics: 'FULL',
      formatting: 'FULL',
      codeActions: 'FULL',
    },
  },
  tsx: {
    languageId: 'tsx',
    displayName: 'TypeScript React',
    extensions: ['.tsx'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: [...COMMON_CODE_PAIRS, ['`', '`'], ['<', '>']],
    surroundingPairs: [...COMMON_CODE_PAIRS, ['`', '`'], ['<', '>']],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'FULL',
      hover: 'FULL',
      definition: 'FULL',
      references: 'FULL',
      symbols: 'FULL',
      diagnostics: 'FULL',
      formatting: 'FULL',
      codeActions: 'FULL',
    },
  },
  javascript: {
    languageId: 'javascript',
    displayName: 'JavaScript',
    extensions: ['.js', '.mjs', '.cjs'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: [...COMMON_CODE_PAIRS, ['`', '`']],
    surroundingPairs: [...COMMON_CODE_PAIRS, ['`', '`']],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'FULL',
      hover: 'FULL',
      definition: 'FULL',
      references: 'FULL',
      symbols: 'FULL',
      diagnostics: 'FULL',
      formatting: 'FULL',
      codeActions: 'FULL',
    },
  },
  jsx: {
    languageId: 'jsx',
    displayName: 'JavaScript React',
    extensions: ['.jsx'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: [...COMMON_CODE_PAIRS, ['`', '`'], ['<', '>']],
    surroundingPairs: [...COMMON_CODE_PAIRS, ['`', '`'], ['<', '>']],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'FULL',
      hover: 'FULL',
      definition: 'FULL',
      references: 'FULL',
      symbols: 'FULL',
      diagnostics: 'FULL',
      formatting: 'FULL',
      codeActions: 'FULL',
    },
  },
  json: {
    languageId: 'json',
    displayName: 'JSON',
    extensions: ['.json'],
    lineComment: null,
    blockComment: null,
    autoClosingPairs: [
      ['{', '}'],
      ['[', ']'],
      ['"', '"'],
    ],
    surroundingPairs: [
      ['{', '}'],
      ['[', ']'],
      ['"', '"'],
    ],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'SYNTAX_ONLY',
      hover: 'SYNTAX_ONLY',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'FULL',
      diagnostics: 'FULL',
      formatting: 'FULL',
      codeActions: 'SYNTAX_ONLY',
    },
  },
  css: {
    languageId: 'css',
    displayName: 'CSS',
    extensions: ['.css'],
    lineComment: null,
    blockComment: ['/*', '*/'],
    autoClosingPairs: COMMON_CODE_PAIRS,
    surroundingPairs: COMMON_CODE_PAIRS,
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'SYNTAX_ONLY',
      hover: 'SYNTAX_ONLY',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'SYNTAX_ONLY',
      formatting: 'SYNTAX_ONLY',
      codeActions: 'UNSUPPORTED',
    },
  },
  html: {
    languageId: 'html',
    displayName: 'HTML',
    extensions: ['.html', '.htm'],
    lineComment: null,
    blockComment: ['<!--', '-->'],
    autoClosingPairs: [
      ['<', '>'],
      ['"', '"'],
      ["'", "'"],
    ],
    surroundingPairs: [
      ['<', '>'],
      ['"', '"'],
      ["'", "'"],
    ],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'UNSUPPORTED',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'Semantic HTML language server is not loaded; lexical keyword suggestions only.',
  },
  markdown: {
    languageId: 'markdown',
    displayName: 'Markdown',
    extensions: ['.md', '.markdown'],
    lineComment: null,
    blockComment: ['<!--', '-->'],
    autoClosingPairs: [
      ['[', ']'],
      ['(', ')'],
      ['`', '`'],
      ['"', '"'],
    ],
    surroundingPairs: [
      ['[', ']'],
      ['(', ')'],
      ['`', '`'],
      ['*', '*'],
    ],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'Heading outline extraction supported; formatting and diagnostics unavailable.',
  },
  arduino: {
    languageId: 'arduino',
    displayName: 'Arduino Sketch',
    extensions: ['.ino', '.pde'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: COMMON_CODE_PAIRS,
    surroundingPairs: COMMON_CODE_PAIRS,
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'Lexical completions & outline supported; firmware compilation diagnostics run via Phase 09.',
  },
  cpp: {
    languageId: 'cpp',
    displayName: 'C++',
    extensions: ['.cpp', '.cc', '.cxx', '.hpp', '.hh', '.hxx'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: COMMON_CODE_PAIRS,
    surroundingPairs: COMMON_CODE_PAIRS,
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'clangd/clang-format daemon is not installed in the sandbox.',
  },
  c: {
    languageId: 'c',
    displayName: 'C',
    extensions: ['.c', '.h'],
    lineComment: '//',
    blockComment: ['/*', '*/'],
    autoClosingPairs: COMMON_CODE_PAIRS,
    surroundingPairs: COMMON_CODE_PAIRS,
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'clangd/clang-format daemon is not installed in the sandbox.',
  },
  python: {
    languageId: 'python',
    displayName: 'Python',
    extensions: ['.py'],
    lineComment: '#',
    blockComment: ['"""', '"""'],
    autoClosingPairs: COMMON_CODE_PAIRS,
    surroundingPairs: COMMON_CODE_PAIRS,
    indentation: { tabSize: 4, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'SYNTAX_ONLY',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
    notes: 'Python LSP (pyright/ruff) is not bundled; lexical completions & def/class outline only.',
  },
  yaml: {
    languageId: 'yaml',
    displayName: 'YAML',
    extensions: ['.yaml', '.yml'],
    lineComment: '#',
    blockComment: null,
    autoClosingPairs: [
      ['{', '}'],
      ['[', ']'],
      ['"', '"'],
      ["'", "'"],
    ],
    surroundingPairs: [
      ['{', '}'],
      ['[', ']'],
      ['"', '"'],
      ["'", "'"],
    ],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'UNSUPPORTED',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
  },
  plaintext: {
    languageId: 'plaintext',
    displayName: 'Plain Text',
    extensions: ['.txt', '.log', '.env'],
    lineComment: null,
    blockComment: null,
    autoClosingPairs: [],
    surroundingPairs: [],
    indentation: { tabSize: 2, insertSpaces: true },
    capabilities: {
      completion: 'LEXICAL_ONLY',
      hover: 'UNSUPPORTED',
      definition: 'UNSUPPORTED',
      references: 'UNSUPPORTED',
      symbols: 'UNSUPPORTED',
      diagnostics: 'UNSUPPORTED',
      formatting: 'UNSUPPORTED',
      codeActions: 'UNSUPPORTED',
    },
  },
};

const EXTENSION_TO_LANGUAGE = new Map<string, EditorLanguageId>();
for (const spec of Object.values(LANGUAGE_CONFIGS)) {
  for (const ext of spec.extensions) {
    EXTENSION_TO_LANGUAGE.set(ext.toLowerCase(), spec.languageId);
  }
}

export function detectLanguageId(input: {
  fileName: string;
  extension?: string;
  explicitLanguageId?: EditorLanguageId;
}): EditorLanguageId {
  if (input.explicitLanguageId) {
    return input.explicitLanguageId;
  }

  const rawExt = (input.extension ?? '').trim().toLowerCase();
  if (rawExt) {
    const normalizedExt = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
    const byExt = EXTENSION_TO_LANGUAGE.get(normalizedExt);
    if (byExt) return byExt;
  }

  const lowerName = input.fileName.trim().toLowerCase();
  const dotIdx = lowerName.lastIndexOf('.');
  if (dotIdx >= 0) {
    const derivedExt = lowerName.slice(dotIdx);
    const byDerived = EXTENSION_TO_LANGUAGE.get(derivedExt);
    if (byDerived) return byDerived;
  }

  return 'plaintext';
}

export function getLanguageConfiguration(
  languageId: EditorLanguageId
): LanguageConfigurationSpec {
  const spec = LANGUAGE_CONFIGS[languageId] ?? LANGUAGE_CONFIGS.plaintext;
  return {
    ...spec,
    extensions: [...spec.extensions],
    autoClosingPairs: spec.autoClosingPairs.map((pair) => [pair[0], pair[1]] as const),
    surroundingPairs: spec.surroundingPairs.map((pair) => [pair[0], pair[1]] as const),
    indentation: { ...spec.indentation },
    capabilities: { ...spec.capabilities },
  };
}

export function listAllLanguageConfigurations(): LanguageConfigurationSpec[] {
  return (Object.keys(LANGUAGE_CONFIGS) as EditorLanguageId[]).map((id) =>
    getLanguageConfiguration(id)
  );
}
